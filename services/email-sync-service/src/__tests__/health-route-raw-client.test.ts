import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { StubMailProvider } from '../providers/mail.provider.js';
import { StubCalendarProvider } from '../providers/calendar.provider.js';
import type { ServiceDeps } from '../routes/types.js';
import { TEST_JWT_SECRET } from '../test/helpers.js';

/**
 * The health route must not run on the tenant-scoped client.
 *
 * A health probe has no tenant: it is called by the container runtime before any
 * request, with no token and nothing bound. The scoped client refuses every raw
 * operation without a tenant, by design, so pointing `/health` at it turns the
 * probe into a 503 and the container into an unhealthy one. That is exactly what
 * happened on the first deploy of b5ee794d: email-sync-service started, listened
 * and answered every `/health` with 503, and the deploy failed at start with
 * "container nexus-email-sync is unhealthy".
 *
 * So the two clients here are the two real behaviours: `healthPrisma` answers
 * `SELECT 1` the way a raw client does, and `scopedPrisma` refuses it with the
 * guard's own message. The case passes only when the health route is wired to the
 * first one, and the control shows what a wrong wiring looks like.
 */

const GUARD_MESSAGE =
  '$queryRaw ran with no tenant in scope. RLS is enforced for this connection, so the query would match nothing.';

const rawClient = { $queryRaw: async () => [{ '?column?': 1 }] };
const scopedClient = {
  $queryRaw: async () => {
    throw new Error(GUARD_MESSAGE);
  },
};

function deps(prisma: unknown): ServiceDeps {
  return {
    prisma: prisma as any,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    mailProviderFor: () => new StubMailProvider(),
    calendarProviderFor: () => new StubCalendarProvider(),
  };
}

async function healthWith(healthPrisma: unknown, requestClient: unknown) {
  process.env.NEXUS_ROUTE_AUTHZ = 'off';
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  const app = await buildApp({
    port: 0,
    jwtSecret: TEST_JWT_SECRET,
    corsOrigins: ['*'],
    deps: deps(requestClient),
    healthPrisma: healthPrisma as any,
    withGraphQL: false,
  });
  await app.ready();
  try {
    const res = await app.inject({ method: 'GET', url: '/health' });
    return { status: res.statusCode, body: res.json() as any };
  } finally {
    await app.close();
  }
}

describe('email-sync-service: /health runs on the raw client, not the scoped one', () => {
  it('answers 200 and healthy when the health route has the raw client', async () => {
    const res = await healthWith(rawClient, scopedClient);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
    expect(res.body.checks?.[0]?.name).toBe('database');
    expect(res.body.checks?.[0]?.status).toBe('pass');
  });

  it('control: answers 503 when the health route is handed the scoped client', async () => {
    const res = await healthWith(scopedClient, scopedClient);
    expect(res.status).toBe(503);
    expect(res.body.checks?.[0]?.status).toBe('fail');
    expect(String(res.body.checks?.[0]?.message)).toContain('no tenant in scope');
  });
});
