/**
 * The gate for incentive-service: a contest is visible to its own tenant and to no other.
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
import { createTenantScopedClient, provisionTenantTable, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/incentive-client/index.js';

const OWNER_URL = process.env.NEXUS_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.NEXUS_TEST_ISOLATION_APP_DATABASE_URL ?? '';

if (!OWNER_URL || !APP_URL) {
  // eslint-disable-next-line no-console
  console.warn('[tenant-isolation] skipping incentive-service: set both isolation database URLs');
}

const describeWithDb = OWNER_URL && APP_URL ? describe : describe.skip;

const TENANT_A = 'tenant-iso-a';
const TENANT_B = 'tenant-iso-b';

describeWithDb('incentive-service: contest is bound to the tenant in scope', () => {
  let owner: any;
  let app: any;
  let scoped: any;

  const row = (tenantId: string, suffix: string) => ({ tenantId, name: `contest-${suffix}`, metric: 'DEALS_WON_COUNT' as const, startDate: new Date(Date.now() - 86_400_000), endDate: new Date(Date.now() + 86_400_000) });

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
      table: 'Contest',
      columns:
        '"id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "name" TEXT NOT NULL, "description" TEXT, "metric" TEXT NOT NULL, "targetValue" DECIMAL(18,2), "startDate" TIMESTAMP(3) NOT NULL, "endDate" TIMESTAMP(3) NOT NULL, "prizeDescription" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP',
      appUrl: APP_URL,
      types: [
        'DO $$ BEGIN CREATE TYPE "ContestMetric" AS ENUM (\'DEALS_WON_COUNT\', \'DEALS_WON_REVENUE\', \'ACTIVITIES_COMPLETED\', \'LEADS_CONVERTED\', \'NEW_LOGOS\'); EXCEPTION WHEN duplicate_object THEN NULL; END $$',
      ],
    });
    await owner.contest.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
    await owner.contest.create({ data: row(TENANT_A, 'a') });
    await owner.contest.create({ data: row(TENANT_B, 'b') });
  });

  afterAll(async () => {
    if (owner) {
      await owner.contest.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
      await owner.$disconnect();
    }
    if (app) await app.$disconnect();
  });

  it('read: returns the seeded row of the tenant in scope', async () => {
    const rows = await runInTenantScope({ tenantId: TENANT_A }, () => scoped.contest.findMany({}));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r: any) => r.tenantId === TENANT_A)).toBe(true);
  });

  it('read: does not return the other tenant row', async () => {
    const rows = await runInTenantScope({ tenantId: TENANT_B }, () => scoped.contest.findMany({}));
    expect(rows.some((r: any) => r.tenantId === TENANT_A)).toBe(false);
    expect(rows.every((r: any) => r.tenantId === TENANT_B)).toBe(true);
  });

  it('write: lands, and a bound read sees it while the other tenant does not', async () => {
    const created = await runInTenantScope({ tenantId: TENANT_A }, () =>
      scoped.contest.create({ data: row(TENANT_A, 'new') })
    );
    const mine = await runInTenantScope({ tenantId: TENANT_A }, () =>
      scoped.contest.findFirst({ where: { id: created.id } })
    );
    expect(mine?.id).toBe(created.id);
    const theirs = await runInTenantScope({ tenantId: TENANT_B }, () =>
      scoped.contest.findFirst({ where: { id: created.id } })
    );
    expect(theirs).toBeNull();
  });

  it('control: with no tenant bound the client refuses instead of querying unscoped', async () => {
    await expect(scoped.contest.findMany({})).rejects.toThrow();
  });
});
