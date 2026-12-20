/**
 * The gate for reporting-service: a saved report is visible to its own tenant and to no other.
 *
 * Posture, stated because it is the whole point: this test is only meaningful when the APP_URL is
 * the non-owner role (`nexus_app`, NOSUPERUSER NOBYPASSRLS) against a database that has the
 * policies installed. Run it as the owner, or at the `role-only` posture, and it passes on the
 * broken code - the queries are unscoped but nothing is enforcing, so the rows come back anyway.
 * That is the trap this file is written to avoid, and it is why the two URLs are separate and why
 * there is no fallback to the owner connection.
 *
 *   NEXUS_TEST_ISOLATION_DATABASE_URL      owner connection, seeding only
 *   NEXUS_TEST_ISOLATION_APP_DATABASE_URL  nexus_app connection, every assertion
 *
 * What it proves: the tenant-scoped client binds `app.current_tenant_id` and the policies answer
 * for that tenant only - the read returns the tenant's seeded row, the other tenant's row is
 * invisible, a write lands and is visible to a bound read, and a query with nothing bound refuses
 * to run rather than running unscoped.
 *
 * What it does NOT prove: that the service's HTTP preHandler fires. The binding here is made by
 * `runInTenantScope` directly, the same call the hook makes; the hook itself is exercised by the
 * route tests, and named as a gap in the branch description.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createService, createTenantScopedClient, provisionTenantTable, requestTenantScopeHook, runInTenantScope } from '@nexus/service-utils';
import { registerBiRoutes } from '../routes/bi.routes.js';
import { PrismaClient } from '../../../../node_modules/.prisma/reporting-client/index.js';

const OWNER_URL = process.env.NEXUS_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.NEXUS_TEST_ISOLATION_APP_DATABASE_URL ?? '';

if (!OWNER_URL || !APP_URL) {
  // eslint-disable-next-line no-console
  console.warn('[tenant-isolation] skipping reporting-service: set both isolation database URLs');
}

const describeWithDb = OWNER_URL && APP_URL ? describe : describe.skip;

const TENANT_A = 'tenant-iso-a';
const TENANT_B = 'tenant-iso-b';

describeWithDb('reporting-service: savedReport is bound to the tenant in scope', () => {
  let owner: any;
  let app: any;
  let scoped: any;

  const row = (tenantId: string, suffix: string) => ({ tenantId, name: `report-${suffix}`, objectType: 'contact', ownerId: 'user-iso' });

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } } });
    app = new PrismaClient({ datasources: { db: { url: APP_URL } } });
    scoped = createTenantScopedClient(app);
    // The Tests job provides nexus_isolation and the probe role, not this service's
    // tables, so the table is created here with the columns this model's own query
    // sends: the case then exercises the service's client rather than a fixture built
    // around it. The policy and the grants come with it, or the case would pass
    // against a client that binds nothing.
    await provisionTenantTable(owner, {
      table: 'SavedReport',
      columns:
        '"id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "name" TEXT NOT NULL, "description" TEXT, "objectType" TEXT NOT NULL, "columns" JSONB NOT NULL DEFAULT \'[]\'::jsonb, "filters" JSONB NOT NULL DEFAULT \'[]\'::jsonb, "groupBy" TEXT, "sortBy" TEXT NOT NULL DEFAULT \'createdAt\', "sortDir" TEXT NOT NULL DEFAULT \'desc\', "isShared" BOOLEAN NOT NULL DEFAULT false, "ownerId" TEXT NOT NULL, "folderId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP',
      appUrl: APP_URL,
    });
    await owner.savedReport.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
    await owner.savedReport.create({ data: row(TENANT_A, 'a') });
    await owner.savedReport.create({ data: row(TENANT_B, 'b') });
  });

  afterAll(async () => {
    if (owner) {
      await owner.savedReport.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
      await owner.$disconnect();
    }
    if (app) await app.$disconnect();
  });

  it('read: returns the seeded row of the tenant in scope', async () => {
    const rows = await runInTenantScope({ tenantId: TENANT_A }, () => scoped.savedReport.findMany({}));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r: any) => r.tenantId === TENANT_A)).toBe(true);
  });

  it('read: does not return the other tenant row', async () => {
    const rows = await runInTenantScope({ tenantId: TENANT_B }, () => scoped.savedReport.findMany({}));
    expect(rows.some((r: any) => r.tenantId === TENANT_A)).toBe(false);
    expect(rows.every((r: any) => r.tenantId === TENANT_B)).toBe(true);
  });

  it('write: lands, and a bound read sees it while the other tenant does not', async () => {
    const created = await runInTenantScope({ tenantId: TENANT_A }, () =>
      scoped.savedReport.create({ data: row(TENANT_A, 'new') })
    );
    const mine = await runInTenantScope({ tenantId: TENANT_A }, () =>
      scoped.savedReport.findFirst({ where: { id: created.id } })
    );
    expect(mine?.id).toBe(created.id);
    const theirs = await runInTenantScope({ tenantId: TENANT_B }, () =>
      scoped.savedReport.findFirst({ where: { id: created.id } })
    );
    expect(theirs).toBeNull();
  });

  it('control: with no tenant bound the client refuses instead of querying unscoped', async () => {
    await expect(scoped.savedReport.findMany({})).rejects.toThrow();
  });
});

it.skipIf(!APP_URL || new URL(APP_URL).username !== 'nexus_app')(
  'BI routes bind a JWT tenant and refuse foreign reads, exports and writes', async () => {
    const database = new PrismaClient({ datasources: { db: { url: APP_URL } } });
    const client = createTenantScopedClient(database);
    const api = await createService({
      name: 'reporting-service', port: 0, jwtSecret: 'isolated-db-test-key-that-is-long-enough',
      corsOrigins: ['http://localhost:3000'],
    });
    api.addHook('preHandler', requestTenantScopeHook());
    await registerBiRoutes(api, client);
    const asTenant = (tenantId: string) => ({
      authorization: 'Bearer ' + (api as any).jwt.sign({ tenantId, sub: 'owner', roles: ['ADMIN'], permissions: ['*'] }),
    });
    const base = '/api/v1/bi/reports';
    try {
      const created = await api.inject({ method: 'POST', url: base, headers: asTenant(TENANT_A), payload: {
        name: 'Open pipeline', isShared: true,
        spec: { dataset: 'deals', perRecord: true, dimensions: [{ field: 'stage_id' }] },
      } });
      expect(created.statusCode, created.body).toBe(201);
      const url = base + '/' + created.json().data.id;
      const read = await api.inject({ method: 'GET', url, headers: asTenant(TENANT_A) });
      expect(read.json().data.spec.perRecord).toBe(true);
      for (const suffix of ['', '/export', '/schedules']) {
        expect((await api.inject({ method: 'GET', url: url + suffix, headers: asTenant(TENANT_B) })).statusCode).toBe(404);
      }
      expect((await api.inject({ method: 'PATCH', url, headers: asTenant(TENANT_B), payload: { name: 'other' } })).statusCode).toBe(404);
      expect((await api.inject({ method: 'DELETE', url, headers: asTenant(TENANT_B) })).statusCode).toBe(404);
    } finally {
      await runInTenantScope({ tenantId: TENANT_A }, () => client.biSavedReport.deleteMany({
        where: { tenantId: TENANT_A, ownerId: 'owner', name: 'Open pipeline' },
      }));
      await api.close();
      await database.$disconnect();
    }
  }
);
