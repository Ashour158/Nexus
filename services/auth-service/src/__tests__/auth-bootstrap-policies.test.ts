/**
 * The auth bootstrap under RLS, as the non-owner role.
 *
 * WHY THIS SUITE EXISTS: four auth tables had no policy at all - Tenant, Session,
 * PasswordReset and MfaConfiguration - because the catalog-derived loop only
 * covers tables with a `tenantId` column and these carry an id or a `userId`
 * instead. Two of the paths that depend on them were measurably broken on main
 * before this patch:
 *
 *   GET /api/v1/users/:slug/availability  -> 500, "user.findFirst ran with no
 *   GET /api/v1/users/by-booking-token/..     tenant in scope"
 *   Mutation.login (graphql)              -> threw at mfaConfiguration.findUnique,
 *                                            same message
 *
 * WHAT IS PROVEN HERE
 *   1. Each new policy admits exactly the rows its setting names, and nothing when
 *      the setting is unset or names something else.
 *   2. Tenant creation works when the id about to be written is bound, and is
 *      refused when nothing is.
 *   3. The real login path runs on the app role with RLS enforced: password login
 *      reads the user through the email arm, the MFA gate reads MfaConfiguration,
 *      a session is created, the refresh token rotates through the token arm, and a
 *      protected read after login sees only that tenant.
 *   4. The catalog guard: no table carries a policy with RLS off, and every table
 *      with no policy is on the named list below with a reason.
 *
 * NOT PROVEN HERE, AND NAMED: the TOTP exchange itself. The challenge is proven as
 * far as the configuration read and the token it returns; generating a valid code
 * needs the encrypted secret and the app-layer key, which is a different harness.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/auth-client/index.js';
import type { AuthPrisma } from '../prisma.js';
import { TOPICS } from '@nexus/kafka';
import { hashPassword } from '@nexus/security';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import {
  withAuthUserId,
  withBoundSettings,
  withResetToken,
  withSessionToken,
  withWorkspaceSlug,
} from '../lib/email-scope.js';
import { RLS_SETTINGS } from '@nexus/service-utils';
import { hashToken } from '../lib/crypto-utils.js';
import { JwksKeyStore } from '../lib/jwt.js';
import { hashRefreshToken, loginWithPassword, refreshTokens, useRawPrismaForAuthLookups } from '../services/session-auth.js';

const OWNER_URL = process.env.AUTH_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.AUTH_TEST_ISOLATION_APP_DATABASE_URL ?? '';

/** What loginWithPassword answers, both branches: a challenge or a session. */
type LoginOutcome = {
  mfaRequired?: boolean;
  mfaToken?: string;
  accessToken?: string;
  refreshToken?: string;
};

function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[auth-bootstrap] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

/**
 * Tables with no policy, each with the reason it has none. This list is the guard:
 * a table that appears here without a reason, or a table that has no policy and is
 * NOT here, fails the last test in this file.
 */
const UNPOLICIED_ON_PURPOSE: Record<string, string> = {
  _prisma_migrations: 'migration bookkeeping, written by the migration runner as the owner',
  UserRole:
    'fifth table of the five-table pass; it follows with the rest of that pass (see the note in 20261211170000)',
};

/**
 * Where the relay note lives, since it is not an exemption: "OutboxMessage" DOES
 * have a policy (it carries a nullable tenantId, so the catalog loop covers it).
 * outbox-relay reads it across tenants with no tenant binding, so the moment this
 * database is forced the relay returns zero rows and relays nothing, with no error.
 * That is why the deploy order requires the relay's dedicated role before auth is
 * enforced, and why nobody should "fix" it by binding a tenant inside the relay.
 */
const RELAY_NOTE =
  'OutboxMessage is policied and the relay reads it across tenants; see the deploy-order note in this patch';

describeWithDb('auth bootstrap under RLS', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let appClient: PrismaClient;
  let keyStore: JwksKeyStore;

  const tenantA = 'tnt-bootstrap-a';
  const tenantB = 'tnt-bootstrap-b';
  const slugA = 'bootstrap-alpha';
  const slugB = 'bootstrap-beta';

  const userMfa = 'usr-bootstrap-mfa';
  const userPlain = 'usr-bootstrap-plain';
  const userB = 'usr-bootstrap-b';
  const emailMfa = 'mfa@alpha.bootstrap';
  const emailPlain = 'plain@alpha.bootstrap';
  const emailB = 'boris@beta.bootstrap';
  const plainPassword = 'Correct-Horse-Battery-9';

  const resetRaw = 'reset-token-raw-bootstrap-value';
  const sessionRaw = 'session-token-raw-bootstrap-value';

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });
    keyStore = new JwksKeyStore();
    await keyStore.generateKeyPair();
    // Exactly what src/index.ts does: the email-keyed lookups run on the raw client
    // while every other statement runs through the scoped one.
    useRawPrismaForAuthLookups(appClient as unknown as AuthPrisma);

    for (const [id, slug, name] of [
      [tenantA, slugA, 'Bootstrap Alpha'],
      [tenantB, slugB, 'Bootstrap Beta'],
    ]) {
      await owner.tenant.upsert({
        where: { id },
        create: { id, slug, name, isActive: true } as never,
        update: { slug, name, isActive: true },
      });
    }

    const passwordHash = await hashPassword(plainPassword);
    for (const [id, tenantId, email, first] of [
      [userMfa, tenantA, emailMfa, 'Mona'],
      [userPlain, tenantA, emailPlain, 'Piet'],
      [userB, tenantB, emailB, 'Boris'],
    ]) {
      await owner.user.upsert({
        where: { id },
        create: {
          id,
          tenantId,
          email,
          keycloakId: `kc-${id}`,
          firstName: first,
          lastName: 'Bootstrap',
          isActive: true,
          passwordHash,
        } as never,
        update: { passwordHash, isActive: true, tenantId },
      });
    }

    await owner.mfaConfiguration.upsert({
      where: { userId: userMfa },
      create: {
        id: 'mfa-bootstrap',
        userId: userMfa,
        secret: 'JBSWY3DPEHPK3PXP',
        method: 'TOTP',
        enabledAt: new Date(),
      } as never,
      update: { enabledAt: new Date() },
    });

    await owner.passwordReset.deleteMany({ where: { userId: userMfa } });
    await owner.passwordReset.create({
      data: { id: 'reset-bootstrap', userId: userMfa, token: hashToken(resetRaw), expiresAt: new Date(Date.now() + 600_000) } as never,
    });

    await owner.session.deleteMany({ where: { id: 'ses-bootstrap' } });
    await owner.session.create({
      data: {
        id: 'ses-bootstrap',
        userId: userMfa,
        refreshTokenHash: hashRefreshToken(sessionRaw),
        familyId: 'fam-bootstrap',
        expiresAt: new Date(Date.now() + 600_000),
      } as never,
    });
  });

  afterAll(async () => {
    await appClient?.$disconnect();
    await owner?.$disconnect();
  });

  // ------------------------------------------------------------------ Tenant
  describe('Tenant', () => {
    it('NEGATIVE CONTROL: with nothing bound the app role reads no tenant at all', async () => {
      const rows = await appClient.$queryRawUnsafe('SELECT id FROM "Tenant"');
      expect(rows).toEqual([]);
    });

    it('admits the tenant whose slug was bound, and only that one', async () => {
      const found = await withWorkspaceSlug(appClient, slugA, (tx) =>
        (tx as never as PrismaClient).tenant.findUnique({ where: { slug: slugA } })
      );
      expect(found?.id).toBe(tenantA);

      const other = await withWorkspaceSlug(appClient, slugA, (tx) =>
        (tx as never as PrismaClient).tenant.findUnique({ where: { slug: slugB } })
      );
      expect(other).toBeNull();
    });

    it('the slug arm is exact: a prefix of the slug admits nothing', async () => {
      const found = await withWorkspaceSlug(appClient, 'bootstrap-alph', (tx) =>
        (tx as never as PrismaClient).tenant.findUnique({ where: { slug: 'bootstrap-alph' } })
      );
      expect(found).toBeNull();
    });

    it('admits the bound tenant by id inside a request scope', async () => {
      const scoped = createTenantScopedClient(appClient as unknown as AuthPrisma);
      const rows = await runInTenantScope({ tenantId: tenantA, userId: userPlain }, () =>
        scoped.tenant.findMany({ select: { id: true } })
      );
      expect(rows).toEqual([{ id: tenantA }]);
    });

    it('refuses to create a tenant when nothing is bound, and accepts it when the new id is', async () => {
      const refused = await appClient.$queryRawUnsafe(
        `INSERT INTO "Tenant" (id, slug, name) VALUES ('tnt-unbound', 'unbound-x', 'Unbound') RETURNING id`
      ).then(
        (rows) => rows,
        (err: Error) => err
      );
      expect(refused instanceof Error).toBe(true);

      const newId = 'tnt-bound-create';
      await owner.tenant.deleteMany({ where: { id: newId } });
      const created = await withBoundSettings(
        appClient,
        { [RLS_SETTINGS.tenant]: newId },
        (tx) =>
          (tx as never as PrismaClient).tenant.create({
            data: { id: newId, slug: 'bound-create', name: 'Bound Create' } as never,
            select: { id: true },
          })
      );
      expect(created.id).toBe(newId);
      await owner.tenant.deleteMany({ where: { id: newId } });
    });
  });

  // ----------------------------------------------------------------- Session
  describe('Session', () => {
    it('NEGATIVE CONTROL: with nothing bound the app role reads no session', async () => {
      const rows = await appClient.$queryRawUnsafe('SELECT id FROM "Session"');
      expect(rows).toEqual([]);
    });

    it('admits the session whose token hash was bound, which is what refresh needs', async () => {
      const row = await withSessionToken(appClient, hashRefreshToken(sessionRaw), (tx) =>
        (tx as never as PrismaClient).session.findFirst({ where: { refreshTokenHash: hashRefreshToken(sessionRaw) } })
      );
      expect(row?.id).toBe('ses-bootstrap');
      expect(row?.userId).toBe(userMfa);
    });

    it('admits nothing for a different hash, so a token cannot reach a sibling', async () => {
      const row = await withSessionToken(appClient, hashRefreshToken('some-other-token'), (tx) =>
        (tx as never as PrismaClient).session.findFirst({ where: { refreshTokenHash: hashRefreshToken(sessionRaw) } })
      );
      expect(row).toBeNull();
    });

    it('admits the bound person their own sessions and nobody else', async () => {
      const scoped = createTenantScopedClient(appClient as unknown as AuthPrisma);
      const rows = await runInTenantScope({ tenantId: tenantA, userId: userMfa }, () =>
        scoped.session.findMany({ select: { id: true, userId: true } })
      );
      expect(rows.every((r) => r.userId === userMfa)).toBe(true);
      expect(rows.map((r) => r.id)).toContain('ses-bootstrap');
    });
  });

  // ----------------------------------------------------------- PasswordReset
  describe('PasswordReset', () => {
    it('admits the reset row whose token hash was bound', async () => {
      const row = await withResetToken(appClient, hashToken(resetRaw), (tx) =>
        (tx as never as PrismaClient).passwordReset.findFirst({ where: { token: hashToken(resetRaw) } })
      );
      expect(row?.id).toBe('reset-bootstrap');
    });

    it('admits nothing for the plaintext of the token, only its hash', async () => {
      const row = await withResetToken(appClient, resetRaw, (tx) =>
        (tx as never as PrismaClient).passwordReset.findFirst({ where: { token: hashToken(resetRaw) } })
      );
      expect(row).toBeNull();
    });

    it('admits the person their own reset rows', async () => {
      const rows = await withAuthUserId(appClient as unknown as AuthPrisma, userMfa, (tx) =>
        (tx as never as PrismaClient).passwordReset.findMany({ select: { id: true, userId: true } })
      );
      expect(rows.every((r) => r.userId === userMfa)).toBe(true);
    });
  });

  // -------------------------------------------------------- MfaConfiguration
  describe('MfaConfiguration', () => {
    it('NEGATIVE CONTROL: with nothing bound the app role reads no MFA row', async () => {
      const rows = await appClient.$queryRawUnsafe('SELECT id FROM "MfaConfiguration"');
      expect(rows).toEqual([]);
    });

    it('admits the configuration to the challenge arm, which is what the verify route needs', async () => {
      const row = await withAuthUserId(appClient as unknown as AuthPrisma, userMfa, (tx) =>
        (tx as never as PrismaClient).mfaConfiguration.findUnique({ where: { userId: userMfa } })
      );
      expect(row?.userId).toBe(userMfa);
      expect(row?.enabledAt).not.toBeNull();
    });

    it('admits the configuration to the authenticated scope arm, which is what enrolment needs', async () => {
      const scoped = createTenantScopedClient(appClient as unknown as AuthPrisma);
      const row = await runInTenantScope({ tenantId: tenantA, userId: userMfa }, () =>
        scoped.mfaConfiguration.findUnique({ where: { userId: userMfa } })
      );
      expect(row?.userId).toBe(userMfa);
    });

    it("admits nothing for somebody else's configuration", async () => {
      const row = await withAuthUserId(appClient as unknown as AuthPrisma, userPlain, (tx) =>
        (tx as never as PrismaClient).mfaConfiguration.findUnique({ where: { userId: userMfa } })
      );
      expect(row).toBeNull();
    });
  });

  // ------------------------------------------------- the login path, end to end
  describe('login on the app role with RLS enforced', () => {
    it('reads the user by email, hits the MFA gate, and hands back a challenge', async () => {
      const scoped = createTenantScopedClient(appClient as unknown as AuthPrisma);
      const result = (await loginWithPassword(
        keyStore,
        scoped,
        { requestContext: { set: () => undefined } } as never,
        emailMfa,
        plainPassword,
        {}
      )) as LoginOutcome;
      expect(result.mfaRequired).toBe(true);
      expect(result.mfaToken).toBeTruthy();
      expect(result.accessToken).toBeUndefined();
    });

    it('issues a session for a user without MFA, and that session rotates', async () => {
      const scoped = createTenantScopedClient(appClient as unknown as AuthPrisma);
      const result = (await loginWithPassword(
        keyStore,
        scoped,
        { requestContext: { set: () => undefined } } as never,
        emailPlain,
        plainPassword,
        {}
      )) as LoginOutcome;
      expect(result.accessToken).toBeTruthy();
      expect(result.refreshToken).toBeTruthy();

      // The row exists, written under the person-keyed arm.
      const stored = await owner.session.findFirst({
        where: { refreshTokenHash: hashRefreshToken(result.refreshToken as string) },
      });
      expect(stored).not.toBeNull();
      expect(stored?.userId).toBe(userPlain);

      // And it rotates: the token arm admits the read, the person arm admits the
      // rotation's write.
      const rotated = await refreshTokens(keyStore, scoped, result.refreshToken as string);
      expect(rotated.refreshToken).not.toBe(result.refreshToken);

      await owner.session.deleteMany({ where: { userId: userPlain } });
    });

    it('a protected read after login sees only that tenant', async () => {
      const scoped = createTenantScopedClient(appClient as unknown as AuthPrisma);
      const rows = await runInTenantScope({ tenantId: tenantA, userId: userPlain }, () =>
        scoped.user.findMany({ select: { id: true, tenantId: true } })
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenantId === tenantA)).toBe(true);
      expect(rows.map((r) => r.id)).not.toContain(userB);
    });

    it('the wrong password still fails, so the binding did not loosen the check', async () => {
      const scoped = createTenantScopedClient(appClient as unknown as AuthPrisma);
      await expect(
        loginWithPassword(
          keyStore,
          scoped,
          { requestContext: { set: () => undefined } } as never,
          emailPlain,
          'definitely-not-the-password',
          {}
        )
      ).rejects.toThrow(/invalid email or password/i);
    });
  });

  it('delivers a usable invitation and reset request through the tenant mail outbox', async () => {
    const { createInvitationsService } = await import('../services/invitations.service.js');
    const { registerRawLookupClient } = await import('../lib/raw-lookup-client.js');
    const { registerAuthRoutes } = await import('../routes/auth.js');
    const { default: Fastify } = await import('fastify');
    const raw = appClient as unknown as AuthPrisma;
    registerRawLookupClient(raw);
    const scoped = createTenantScopedClient(raw);
    const frontendUrl = 'https://pilot.example.test';
    const service = createInvitationsService({ prisma: scoped, keyStore, frontendUrl });
    const email = 'pilot-' + crypto.randomUUID() + '@example.test';
    const role = await owner.role.upsert({
      where: { tenantId_name: { tenantId: tenantA, name: 'SALES_REP' } },
      create: { tenantId: tenantA, name: 'SALES_REP', isSystem: true }, update: {},
    });
    const asAdmin = <T>(fn: () => Promise<T>) => runInTenantScope({ tenantId: tenantA, userId: userPlain }, fn);
    const invite = () => asAdmin(() => service.createInvitation(tenantA, userPlain, {
      email, roleIds: [role.id], firstName: 'Sales', lastName: 'Pilot',
    }, ['*']));
    const mailLink = async (kind: string) => {
      const mail = await owner.outboxMessage.findFirstOrThrow({
        where: { tenantId: tenantA, eventType: 'notification.requested', AND: [
          { payload: { path: ['to'], equals: email } },
          { payload: { path: ['notificationType'], equals: kind } },
        ] }, orderBy: { createdAt: 'desc' },
      });
      expect(mail.topic).toBe(TOPICS.NOTIFICATIONS);
      expect(mail.headers).toMatchObject({ source: 'auth-service', tenantId: tenantA, eventType: 'notification.requested' });
      expect(mail.payload).toMatchObject({ channel: 'email', to: email, notificationType: kind });
      const url = new URL((mail.payload as {actionUrl:string}).actionUrl);
      expect(url.origin).toBe(frontendUrl);
      expect(url.pathname).toBe(kind === 'password.reset' ? '/reset-password' : '/accept-invitation');
      const token = url.searchParams.get('token');
      if (!token) throw Error('Missing mail credential');
      return token;
    };
    const initialPending = (await asAdmin(() => service.listInvitations(tenantA, { status: 'PENDING' }))).total;
    const first = await invite();
    const revoked = await mailLink('organization.invitation');
    await owner.invitation.createMany({ data: Array.from({length: 201}, (_, index) => ({
      tenantId: tenantA, email: index + '-' + email, tokenHash: hashToken(crypto.randomUUID()),
      roleIds: [role.id], acceptedAt: new Date(), expiresAt: new Date(Date.now()+60000),
      createdAt: new Date(Date.now()+index+1000),
    })) });
    const pending = await asAdmin(() => service.listInvitations(tenantA, { status: 'PENDING' }));
    expect(pending.invitations.some(x => x.id === first.invitation.id)).toBe(true);
    expect((await asAdmin(() => service.listInvitations(tenantA, { status:'ACCEPTED', page: 9, limit: 25 }))).total).toBeGreaterThan(200);
    await owner.invitation.createMany({ data: Array.from({ length: 200 }, (_, index) => ({
      tenantId: tenantA, email: 'pending-' + index + '-' + email, tokenHash: hashToken(crypto.randomUUID()),
      roleIds: [role.id], expiresAt: new Date(Date.now() + 600000),
      createdAt: new Date(Date.now() + index + 1000),
    })) });
    const lastPage = await asAdmin(() => service.listInvitations(tenantA, { status: 'PENDING', page: 9, limit: 25 }));
    expect(lastPage.total).toBe(initialPending + 201);
    expect(lastPage.invitations[0]?.id).toBe(first.invitation.id);
    const byEmail = () => asAdmin(() => service.listInvitations(tenantA, { status: 'PENDING', email }));
    expect((await byEmail()).total).toBe(1);
    await asAdmin(() => service.revokeInvitation(tenantA, userPlain, first.invitation.id));
    expect((await byEmail()).total).toBe(0);
    await expect(service.previewInvitation(revoked)).rejects.toThrow(/withdrawn/i);
    const replacement = await invite();
    expect((await byEmail()).invitations.map(row => row.id)).toEqual([replacement.invitation.id]);
    await expect(service.previewInvitation(revoked)).rejects.toThrow(/withdrawn/i);
    const token = await mailLink('organization.invitation');
    expect((await service.previewInvitation(token)).organisationSlug).toBe(slugA);
    const request = { requestContext: { set: () => undefined } } as never;
    const accepted = await service.acceptInvitation(request, { token, password: plainPassword }, {});
    expect('accessToken' in accepted).toBe(true);
    expect((await byEmail()).total).toBe(0);
    await owner.invitation.deleteMany({ where: { tenantId: tenantA, email: { endsWith: '-' + email } } });
    await expect(service.acceptInvitation(request, { token, password: plainPassword }, {})).rejects.toThrow();
    const app = Fastify();
    const previous = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = frontendUrl;
    try {
      await registerAuthRoutes(app, scoped, keyStore, null as never, null as never);
      const response = await app.inject({ method:'POST', url:'/api/v1/auth/forgot-password', payload:{ email, workspaceSlug: slugA } });
      expect(response.statusCode).toBe(200);
      const reset = await mailLink('password.reset');
      const user = await owner.user.findFirstOrThrow({where:{tenantId:tenantA,email}});
      expect(await owner.passwordReset.count({where:{userId:user.id,token:hashToken(reset)}})).toBe(1);
      const newPassword = 'Now-Changed-77-Pilot!';
      const useLink = () => app.inject({method:'POST',url:'/api/v1/auth/reset-password', payload:{token:reset,newPassword}});
      const results = await Promise.all([useLink(),useLink()]);
      expect(results.filter(r => r.statusCode === 200)).toHaveLength(1);
      expect(await owner.session.count({where:{userId:user.id}})).toBe(0);
      const signedIn = await loginWithPassword(keyStore, scoped, request, email, newPassword, {}, slugA);
      expect('accessToken' in signedIn).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = previous;
      await app.close();
    }
  }, 30000);

  // ------------------------------------------------------------- catalog guard
  describe('the catalog guard', () => {
    const PROTECTED = ['Tenant', 'Session', 'PasswordReset', 'MfaConfiguration'];

    it('every tenant-scoped table has RLS on and at least one policy', async () => {
      // The question the loop asks, asked back at it: a table with a tenantId
      // column must have a policy, and that policy must be able to fire.
      const rows = await owner.$queryRawUnsafe<Array<{ table_name: string; rls: boolean; policies: bigint }>>(
        `SELECT c.relname AS table_name,
                c.relrowsecurity AS rls,
                (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind = 'r' AND n.nspname = 'public'
            AND EXISTS (SELECT 1 FROM information_schema.columns col
                         WHERE col.table_schema = 'public' AND col.table_name = c.relname
                           AND col.column_name = 'tenantId')
          ORDER BY c.relname`
      );
      expect(rows.length).toBeGreaterThan(0);
      const offenders = rows
        .filter((r) => !r.rls || Number(r.policies) === 0)
        .map((r) => `${r.table_name} (rls=${r.rls}, policies=${Number(r.policies)})`);
      expect(offenders).toEqual([]);
    });

    it('the four tables this patch polices are among them, with RLS on', async () => {
      for (const table of PROTECTED) {
        const rows = await owner.$queryRawUnsafe<Array<{ rls: boolean; policies: bigint }>>(
          `SELECT c.relrowsecurity AS rls,
                  (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = $1) AS policies
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = $1`,
          table
        );
        expect(rows.length, table).toBe(1);
        expect(Number(rows[0].policies), table).toBeGreaterThan(0);
        expect(rows[0].rls, table).toBe(true);
      }
      expect(RELAY_NOTE.length).toBeGreaterThan(20);
    });

    it('no table carries a policy while RLS is off', async () => {
      const rows = await owner.$queryRawUnsafe<Array<{ table_name: string }>>(
        `SELECT c.relname AS table_name
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind = 'r' AND n.nspname = 'public' AND c.relrowsecurity = false
            AND EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname)`
      );
      expect(rows.map((r) => r.table_name)).toEqual([]);
    });

    it('every table with no policy is on the named list with a reason', async () => {
      const rows = await owner.$queryRawUnsafe<Array<{ table_name: string }>>(
        `SELECT c.relname AS table_name
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind = 'r' AND n.nspname = 'public'
            AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname)`
      );
      const unexplained = rows
        .map((r) => r.table_name)
        .filter((name) => !Object.prototype.hasOwnProperty.call(UNPOLICIED_ON_PURPOSE, name));
      expect(unexplained).toEqual([]);
      for (const [table, reason] of Object.entries(UNPOLICIED_ON_PURPOSE)) {
        expect(reason.length, `${table} needs a reason, not a label`).toBeGreaterThan(20);
      }
    });
  });
});
