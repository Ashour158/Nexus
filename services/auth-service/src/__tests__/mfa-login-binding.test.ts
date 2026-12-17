/**
 * The mid-login MFA verify path under RLS.
 *
 * WHY THIS SUITE EXISTS: POST /api/v1/auth/mfa/verify takes an mfaToken, verifies
 * it, and then read MfaConfiguration and User on the tenant-scoped client with
 * NOTHING bound: no JWT on that route, no runInTenantScope, and no
 * app.auth_user_id. MfaConfiguration had no policy at all, which is the only
 * reason the config read ever returned a row; the User read after it matched no
 * policy and returned null, so the route answered "User not found". Every
 * MFA-enabled login therefore failed at the second step, and the failure was a
 * 401 that read like a wrong code.
 *
 * WHAT IS PROVEN
 *   1. THE MEASURED CASE, and the negative control for the fix: as the app role
 *      with no setting bound, the two reads this route performs - the MFA
 *      configuration by userId, and the user by id - return nothing for a user
 *      that exists and is visible to the owner. That is the state the route was
 *      in, and it is what made a correct credential look wrong.
 *   2. With app.auth_user_id bound - what the route now does with the sub from
 *      the verified mfaToken - both reads return their rows, and the route
 *      completes the mid-login exchange and issues a session.
 *   3. A user with a valid challenge token and no enabled MFA configuration gets
 *      its own message, not "invalid code". The three failures no longer
 *      collapse into one that blames the person.
 *
 * WHAT THIS DOES NOT PROVE: it drives the registered route on a Fastify instance
 * built here, with a key store whose verify() returns a challenge payload. It
 * does not prove the mfaToken that login issues is the one this route accepts;
 * that is the login flow's own suite.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, randomBytes, createCipheriv } from 'node:crypto';
import { TOTP, Secret } from 'otpauth';
import { PrismaClient } from '../../../../node_modules/.prisma/auth-client/index.js';
import { createTenantScopedClient } from '@nexus/service-utils';

const OWNER_URL = process.env.AUTH_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.AUTH_TEST_ISOLATION_APP_DATABASE_URL ?? '';

function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[mfa-login-binding] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

// Same construction as src/services/mfa.service.ts: sha256 of the key as the AES
// key, then iv || authTag || ciphertext, base64. Duplicated here rather than
// exported from the service, because a test that asks the code under test to
// produce its own fixture cannot catch the code under test getting it wrong.
const MFA_KEY = 'mfa-login-binding-test-key-0123456789';
function encryptSecret(plaintext: string): string {
  const key = createHash('sha256').update(MFA_KEY).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

// The real app maps a thrown error carrying a statusCode to that status; this
// instance has to do the same or every 401 reads as a 500.
function withErrorHandler(instance: FastifyInstance): FastifyInstance {
  instance.setErrorHandler((err, _request, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    void reply.status(status).send({ error: { message: err instanceof Error ? err.message : String(err) } });
  });
  return instance;
}

describeWithDb('mid-login MFA verify under RLS', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let appClient: PrismaClient;
  let app: FastifyInstance;
  let secretBase32: string;
  let validCode: string;

  const tenantId = 'mfa-tenant-a';
  const otherTenantId = 'mfa-tenant-b';
  const userId = 'mfa-user-a';
  const noConfigUserId = 'mfa-user-noconfig';

  beforeAll(async () => {
    process.env.MFA_ENCRYPTION_KEY = MFA_KEY;

    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });

    for (const [id, slug, name] of [
      [tenantId, 'mfa-alpha', 'MFA Alpha'],
      [otherTenantId, 'mfa-beta', 'MFA Beta'],
    ]) {
      await owner.tenant.upsert({
        where: { id },
        create: { id, slug, name, isActive: true } as never,
        update: {},
      });
    }
    for (const [id, tid, email] of [
      [userId, tenantId, 'mfa-a@alpha.example'],
      [noConfigUserId, tenantId, 'mfa-noconfig@alpha.example'],
    ]) {
      await owner.user.upsert({
        where: { id },
        create: { id, tenantId: tid, email, keycloakId: 'kc-' + id, firstName: 'Mfa', lastName: 'Test', isActive: true } as never,
        update: {},
      });
    }

    secretBase32 = new Secret({ size: 20 }).base32;
    validCode = new TOTP({ secret: Secret.fromBase32(secretBase32), digits: 6, period: 30 }).generate();
    await owner.mfaConfiguration.upsert({
      where: { userId },
      create: {
        userId,
        secret: encryptSecret(secretBase32),
        method: 'TOTP',
        backupCodes: [],
        enabledAt: new Date(),
      } as never,
      update: { secret: encryptSecret(secretBase32), enabledAt: new Date() } as never,
    });

    // Imported after the env var above, because mfa.service throws at module load
    // when no encryption key is configured.
    const { registerMfaRoutes } = await import('../routes/mfa.routes.js');
    const { registerRawLookupClient } = await import('../lib/raw-lookup-client.js');
    // src/index.ts registers the raw client for the pre-tenant lookups and hands
    // the routes a tenant-scoped client. The session insert at the end of this
    // route is a write on that client, so the suite has to wire it the same way
    // or it would be testing a wiring the service does not ship.
    registerRawLookupClient(appClient as never);
    const keyStore = {
      verify: async () => ({ payload: { sub: userId, type: 'mfa_challenge' }, protectedHeader: {} }),
      sign: async () => 'signed-access-token',
    };
    app = withErrorHandler(Fastify());
    await registerMfaRoutes(app, createTenantScopedClient(appClient as never) as never, keyStore as never);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await appClient?.$disconnect();
    await owner?.$disconnect();
  });

  it('THE MEASURED CASE: with no setting bound the two reads this route makes return nothing', async () => {
    // The owner sees both rows, so the rows exist and the absence below is the
    // policy, not a missing fixture.
    expect(await owner.mfaConfiguration.findUnique({ where: { userId } })).not.toBeNull();
    expect(await owner.user.findUnique({ where: { id: userId } })).not.toBeNull();

    // The read the route made second, with no app.auth_user_id bound: nothing.
    // This is the defect as a value rather than a claim.
    expect(await appClient.user.findUnique({ where: { id: userId } })).toBeNull();

    // The read the route made first. It returns a row only while RLS is disabled
    // on MfaConfiguration; once that table is policed, an unbound read returns
    // nothing like the user read does. Asserted against the catalog rather than
    // against today's answer, so closing that gap changes the meaning of this
    // test rather than breaking it silently.
    const [{ relrowsecurity }] = await owner.$queryRaw<{ relrowsecurity: boolean }[]>`
      SELECT relrowsecurity FROM pg_class
       WHERE relname = 'MfaConfiguration' AND relnamespace = 'public'::regnamespace`;
    const configSeen = await appClient.mfaConfiguration.findUnique({ where: { userId } });
    expect(configSeen === null).toBe(relrowsecurity);
  });

  it('completes the mid-login exchange once the challenge token names the user', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      payload: { mfaToken: 'challenge-token', code: validCode },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data?: { accessToken?: string; refreshToken?: string } };
    expect(body.data?.accessToken).toBe('signed-access-token');
    expect(typeof body.data?.refreshToken).toBe('string');
  });

  it('does not blame the code when the account has no enabled MFA configuration', async () => {
    const { registerMfaRoutes } = await import('../routes/mfa.routes.js');
    const noConfigApp = withErrorHandler(Fastify());
    const keyStore = {
      verify: async () => ({ payload: { sub: noConfigUserId, type: 'mfa_challenge' }, protectedHeader: {} }),
      sign: async () => 'signed-access-token',
    };
    await registerMfaRoutes(
      noConfigApp,
      createTenantScopedClient(appClient as never) as never,
      keyStore as never
    );
    await noConfigApp.ready();
    try {
      const res = await noConfigApp.inject({
        method: 'POST',
        url: '/api/v1/auth/mfa/verify',
        payload: { mfaToken: 'challenge-token', code: validCode },
      });
      expect(res.statusCode, res.body).toBe(401);
      const body = res.json() as { error?: { message?: string } | string; message?: string };
      const message = typeof body.error === 'string' ? body.error : (body.error?.message ?? body.message ?? '');
      expect(message).toContain('not configured');
      expect(message).not.toContain('Invalid TOTP');
    } finally {
      await noConfigApp.close();
    }
  });
});
