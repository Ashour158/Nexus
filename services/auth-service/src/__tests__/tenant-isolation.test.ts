/**
 * The email-keyed identity lookups under RLS, as the non-owner role.
 *
 * WHY THIS SUITE EXISTS: login, the workspace picker and password reset start
 * from an email address and derive the tenant FROM the row they find. Under the
 * tenant_isolation policy that read matches nothing, so before this slice the
 * product could not be logged into at all once policies were on. The fix is a
 * policy on User keyed on a transaction-local `app.auth_email` plus the
 * withAuthEmail helper in src/lib/email-scope.ts.
 *
 * WHAT IS PROVEN
 *   1. The login lookup finds the user for a known email, and finds nothing for
 *      an unknown one — the same shape the route turns into its uniform
 *      "Invalid email or password", so the failure does not change.
 *   2. The workspaces lookup returns that email's workspaces and no other.
 *   3. A bound email reads only its own rows: it cannot enumerate another
 *      customer's users, which is what a looser predicate (LIKE, domain suffix)
 *      would allow.
 *   4. Unset and empty admit nothing (fail closed).
 *   5. Once the row is found, the tenant can be bound and the write login does
 *      next (lastLoginAt) succeeds, while another tenant's user stays invisible.
 *
 * NOT PROVEN HERE, AND NAMED: this drives the service functions the routes call,
 * not the Fastify app. The auth app needs its JWKS key store and Kafka producer
 * to boot, which is a separate harness; the RLS behaviour is entirely in the
 * lookups below.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/auth-client/index.js';
import { withAuthEmail, withAuthUserId, withInviteToken } from '../lib/email-scope.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';

const OWNER_URL = process.env.AUTH_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.AUTH_TEST_ISOLATION_APP_DATABASE_URL ?? '';

function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[auth-isolation] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

// PRECONDITION, stated because it cost sixteen hours to discover: this suite
// needs row level security ENABLED on the tables it reads, not merely a policy
// installed. `prisma migrate deploy` installs the policy and does not enable
// RLS, so a database built that way reads every tenant's users and these tests
// fail. CI runs scripts/db/apply-rls.sh against nexus_auth first, which is what
// a deploy does; tests/tenant-isolation/policy-guard.test.ts asserts the same
// invariant over the catalog.
describeWithDb('auth email lookups under RLS', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let appClient: PrismaClient;

  const tenantA = 'tenant-a';
  const tenantB = 'tenant-b';
  const emailA = 'amina@alpha.example';
  const emailB = 'boris@beta.example';

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });

    for (const [id, slug, name] of [
      [tenantA, 'alpha', 'Alpha'],
      [tenantB, 'beta', 'Beta'],
    ]) {
      await owner.tenant.upsert({
        where: { id },
        create: { id, slug, name, isActive: true } as never,
        update: {},
      });
    }
    for (const [id, tenantId, email, first] of [
      ['user-a', tenantA, emailA, 'Amina'],
      ['user-b', tenantB, emailB, 'Boris'],
    ]) {
      await owner.user.upsert({
        where: { id },
        create: { id, tenantId, email, keycloakId: 'kc-' + id, firstName: first, lastName: 'Test', isActive: true } as never,
        update: {},
      });
    }
  });

  afterAll(async () => {
    await appClient?.$disconnect();
    await owner?.$disconnect();
  });

  it('NEGATIVE CONTROL: the app role with no email bound cannot read a user', async () => {
    const rows = await appClient.$queryRawUnsafe('SELECT id FROM "User"');
    expect(rows).toEqual([]);
  });

  it('finds the user for a known email, which is what login needs', async () => {
    const user = await withAuthEmail(appClient, emailA, (tx) =>
      tx.user.findFirst({ where: { email: emailA, isActive: true } })
    );
    expect(user?.id).toBe('user-a');
    expect(user?.tenantId).toBe(tenantA);
  });

  it('finds nothing for an unknown email, so the failure shape does not change', async () => {
    const user = await withAuthEmail(appClient, 'nobody@alpha.example', (tx) =>
      tx.user.findFirst({ where: { email: 'nobody@alpha.example', isActive: true } })
    );
    expect(user).toBeNull();
  });

  it('lists only that email workspaces, which is what the picker needs', async () => {
    const rows = await withAuthEmail(appClient, emailA, (tx) =>
      tx.user.findMany({ where: { email: emailA, isActive: true }, select: { tenantId: true } })
    );
    expect(rows).toEqual([{ tenantId: tenantA }]);
  });

  it("cannot enumerate another customer's users through the bound email", async () => {
    const rows = await withAuthEmail(appClient, emailA, (tx) =>
      tx.user.findMany({ select: { id: true, email: true } })
    );
    expect(rows).toEqual([{ id: 'user-a', email: emailA }]);
  });

  it('admits nothing when the email setting is unset (fails closed)', async () => {
    const rows = await appClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.auth_email', '', true)`);
      return tx.$queryRawUnsafe('SELECT id FROM "User"');
    });
    expect(rows).toEqual([]);
  });

  it('admits nothing for a domain suffix, so the predicate is exact', async () => {
    const rows = await withAuthEmail(appClient, 'alpha.example', (tx) =>
      tx.user.findMany({ select: { id: true } })
    );
    expect(rows).toEqual([]);
  });

  it('lets login finish its write once the tenant is bound, and still hides the other tenant', async () => {
    const user = await withAuthEmail(appClient, emailA, (tx) =>
      tx.user.findFirst({ where: { email: emailA } })
    );
    expect(user).not.toBeNull();

    // The service runs these on the scoped client (src/index.ts), so this mirrors
    // that: the tenant is bound, and the write and read both go through it.
    const scoped = createTenantScopedClient(appClient);
    const updated = await runInTenantScope({ tenantId: user!.tenantId, userId: user!.id }, async () => {
      await scoped.user.update({ where: { id: user!.id }, data: { lastLoginAt: new Date() } });
      return scoped.user.findMany({ select: { id: true } });
    });
    expect(updated).toEqual([{ id: 'user-a' }]);
  });

  /**
   * The reset link and the invitation link. Both are public paths where the
   * token is the credential, and both are the shape an attacker would actually
   * try: a reset link for a tenant A user must not reach tenant B, and an invite
   * token must not resolve a tenant it was not issued for. Both fail closed
   * today, which is exactly why they would also have looked green today.
   */
  describe('reset and invitation lookups', () => {
    const resetTokenA = 'resetTokenForUserA00000000000000000';
    const inviteHashA = 'inviteHashForTenantA0000000000000000000000000000000000000000000000';
    const inviteHashB = 'inviteHashForTenantB1111111111111111111111111111111111111111111111';

    beforeAll(async () => {
      // upsert, not create: this fixture has a fixed id, so a second run of the
      // suite against the same database used to die with P2002 instead of
      // testing anything. A suite that only passes on a freshly created database
      // is a suite that will lie to somebody in CI.
      await owner.passwordReset.upsert({
        where: { id: 'reset-a' },
        create: {
          id: 'reset-a',
          userId: 'user-a',
          token: resetTokenA,
          expiresAt: new Date(Date.now() + 3_600_000),
        } as never,
        update: { token: resetTokenA, expiresAt: new Date(Date.now() + 3_600_000) } as never,
      });
      for (const [id, tenantId, tokenHash] of [
        ['inv-a', 'tenant-a', inviteHashA],
        ['inv-b', 'tenant-b', inviteHashB],
      ]) {
        await owner.invitation.upsert({
          where: { id },
          create: {
            id,
            tenantId,
            email: `invitee@${tenantId}.example`,
            roleIds: [],
            tokenHash,
            expiresAt: new Date(Date.now() + 86_400_000),
          } as never,
          update: {},
        });
      }
    });

    it('resolves the user behind a reset row, and only that user', async () => {
      const rows = await withAuthUserId(appClient, 'user-a', (tx) =>
        tx.user.findMany({ select: { id: true, tenantId: true } })
      );
      expect(rows).toEqual([{ id: 'user-a', tenantId: tenantA }]);
    });

    it("cannot read tenant B through tenant A's reset user id", async () => {
      const rows = await withAuthUserId(appClient, 'user-a', (tx) =>
        tx.user.findMany({ where: { tenantId: tenantB }, select: { id: true } })
      );
      expect(rows).toEqual([]);
      const byId = await withAuthUserId(appClient, 'user-a', (tx) =>
        tx.user.findFirst({ where: { id: 'user-b' }, select: { id: true } })
      );
      expect(byId).toBeNull();
    });

    it('admits nothing with no reset user id bound, and nothing with an empty one', async () => {
      const unset = await appClient.$transaction(async (tx) => tx.$queryRawUnsafe('SELECT id FROM "User"'));
      expect(unset).toEqual([]);
      const empty = await appClient.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.auth_user_id', '', true)`);
        return tx.$queryRawUnsafe('SELECT id FROM "User"');
      });
      expect(empty).toEqual([]);
    });

    it('resolves exactly the invitation a token names, for either tenant', async () => {
      const a = await withInviteToken(appClient, inviteHashA, (tx) =>
        tx.invitation.findMany({ select: { id: true, tenantId: true } })
      );
      expect(a).toEqual([{ id: 'inv-a', tenantId: tenantA }]);
      const b = await withInviteToken(appClient, inviteHashB, (tx) =>
        tx.invitation.findMany({ select: { id: true, tenantId: true } })
      );
      expect(b).toEqual([{ id: 'inv-b', tenantId: tenantB }]);
    });

    it("does not let tenant A's invite token resolve anything in tenant B", async () => {
      const rows = await withInviteToken(appClient, inviteHashA, (tx) =>
        tx.invitation.findMany({ where: { tenantId: tenantB }, select: { id: true } })
      );
      expect(rows).toEqual([]);
    });

    it('admits no invitation with the token setting unset or empty', async () => {
      const unset = await appClient.$transaction(async (tx) =>
        tx.$queryRawUnsafe('SELECT id FROM "Invitation"')
      );
      expect(unset).toEqual([]);
      const empty = await appClient.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.invite_token', '', true)`);
        return tx.$queryRawUnsafe('SELECT id FROM "Invitation"');
      });
      expect(empty).toEqual([]);
    });
  });
});
