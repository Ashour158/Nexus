import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/data-client/index.js';
import { createService } from '../server.js';
import { createTenantScopedClient } from '../tenant-scope.js';
import { requestTenantScopeHook } from '../tenant-scope.js';
import { provisionTenantTable } from '../testing/tenant-isolation-db.js';

/**
 * The route-level proof for the tenant binding: a real Fastify app, a real JWT, a real policied
 * database, and a route whose only query is a count against a tenant-scoped table.
 *
 * This is the piece the client-level tests cannot cover. They bind with `runInTenantScope`
 * directly; this drives the HTTP path, so it proves the thing that actually binds on a request -
 * `requestTenantScopeHook()` in the preHandler - and it is the same hook every converted service
 * installs. If the hook is removed, the count comes back as every tenant's rows and the assertions
 * below fail.
 *
 * Gated on the same two variables as the per-service isolation tests, and for the same reason:
 * against the owner, or at role-only, nothing is enforced and this passes on a service with no
 * binding at all.
 *
 *   NEXUS_TEST_ISOLATION_DATABASE_URL      owner connection, seeding and the negative control
 *   NEXUS_TEST_ISOLATION_APP_DATABASE_URL  nexus_app connection, the app under test
 *
 * The probe queries data-service's "RecycleBinItem" because it is a tenant-scoped table with a
 * policy installed, and it is reached through the app connection, which is what makes the count
 * meaningful. What it does NOT prove: that any particular service installed the hook - that is the
 * gate's job (scripts/check-tenant-binding.mjs A3) plus a review of each index.ts.
 */

const OWNER_URL = process.env.NEXUS_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.NEXUS_TEST_ISOLATION_APP_DATABASE_URL ?? '';
const JWT_SECRET = 'route-probe-secret-value-at-least-32-chars';

if (!OWNER_URL || !APP_URL) {
  // eslint-disable-next-line no-console
  console.warn('[route-tenant-scope] skipping: set both isolation database URLs');
}

const describeWithDb = OWNER_URL && APP_URL ? describe : describe.skip;

const TENANT_A = 'tenant-route-a';
const TENANT_B = 'tenant-route-b';

function b64url(input: Buffer | string) {
  return Buffer.from(input).toString('base64url');
}

function signToken(tenantId: string, sub = 'user-route') {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ sub, tenantId, exp: Math.floor(Date.now() / 1000) + 3600 }));
  const sig = createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

/** A row shape data-service's RecycleBinItem requires. */
function recycleRow(tenantId: string, suffix: string) {
  return {
    tenantId,
    module: 'crm',
    recordId: `route-${suffix}`,
    recordSnapshot: {},
    deletedBy: 'user-route',
    expiresAt: new Date(Date.now() + 86_400_000),
  };
}

async function buildProbeApp(withHook: boolean) {
  const app = await createService({ name: 'route-probe', port: 0, jwtSecret: JWT_SECRET, corsOrigins: ['http://localhost:3000'] } as never);
  const raw = new PrismaClient({ datasources: { db: { url: APP_URL } } });
  const scoped = createTenantScopedClient(raw);
  if (withHook) app.addHook('preHandler', requestTenantScopeHook());
  app.get('/probe', async () => {
    const rows = (await scoped.$queryRawUnsafe(
      'SELECT count(*)::int AS n FROM "RecycleBinItem"'
    )) as Array<{ n: number }>;
    return { n: rows[0]?.n ?? -1 };
  });
  await app.ready();
  return { app, raw };
}

describeWithDb('requestTenantScopeHook binds the tenant on a real request', () => {
  let owner: any;
  let green: { app: any; raw: any };
  let red: { app: any; raw: any };

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } } });
    // The Tests job provides nexus_isolation and the probe role, not this service's
    // tables, so the table is created here with the columns this model's own query
    // sends: the case then exercises the service's client rather than a fixture built
    // around it. The policy and the grants come with it, or the case would pass
    // against a client that binds nothing.
    await provisionTenantTable(owner, {
      table: 'RecycleBinItem',
      columns:
        '"id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "module" TEXT NOT NULL, "recordId" TEXT NOT NULL, "recordSnapshot" JSONB NOT NULL DEFAULT \'{}\'::jsonb, "deletedBy" TEXT NOT NULL, "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "expiresAt" TIMESTAMP(3) NOT NULL',
      appUrl: APP_URL,
    });
    await owner.recycleBinItem.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
    await owner.recycleBinItem.create({ data: recycleRow(TENANT_A, 'a1') });
    await owner.recycleBinItem.create({ data: recycleRow(TENANT_B, 'b1') });
    await owner.recycleBinItem.create({ data: recycleRow(TENANT_B, 'b2') });
    green = await buildProbeApp(true);
    red = await buildProbeApp(false);
  });

  afterAll(async () => {
    for (const a of [green?.app, red?.app]) if (a) await a.close();
    for (const c of [green?.raw, red?.raw]) if (c) await c.$disconnect();
    if (owner) {
      await owner.recycleBinItem.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
      await owner.$disconnect();
    }
  });

  it('a request for tenant A counts only tenant A rows', async () => {
    const res = await green.app.inject({
      method: 'GET',
      url: '/probe',
      headers: { authorization: `Bearer ${signToken(TENANT_A)}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ n: 1 });
  });

  it('a request for tenant B counts only tenant B rows', async () => {
    const res = await green.app.inject({
      method: 'GET',
      url: '/probe',
      headers: { authorization: `Bearer ${signToken(TENANT_B)}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ n: 2 });
  });

  it('control: without the hook the same request sees every tenant rows', async () => {
    const res = await red.app.inject({
      method: 'GET',
      url: '/probe',
      headers: { authorization: `Bearer ${signToken(TENANT_A)}` },
    });
    // 3 seeded rows across both tenants, or a 500 because the client refused to query unbound.
    const sawEverything = res.statusCode === 200 && res.json().n === 3;
    const refused = res.statusCode >= 500;
    expect(sawEverything || refused).toBe(true);
    expect(res.statusCode === 200 && res.json().n === 1).toBe(false);
  });
});
