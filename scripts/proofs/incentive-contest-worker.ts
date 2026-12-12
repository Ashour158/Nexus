/**
 * Proof: incentive-service's leaderboard worker, tenant by tenant.
 *
 * Run from services/incentive-service (copy this file in, run it, delete it), the
 * way the other proofs in this directory are run:
 *
 *   cp ../../scripts/proofs/incentive-contest-worker.ts prove-worker.ts
 *   INCENTIVE_DATABASE_URL=postgresql://nexus_app@127.0.0.1:5432/nexus_incentive \
 *   SWEEPER_DATABASE_URL=postgresql://nexus_sweeper@127.0.0.1:5432/nexus_incentive \
 *     npx tsx prove-worker.ts
 *
 * The database must be built the production way: prisma migrate deploy, then
 * 20261210120200_app_role.sql, 20261210120000_tenant_isolation_rls.sql,
 * 20261212000000_sweeper_role.sql and 20261212250000_incentive_sweeper_grants.sql.
 *
 * What it shows: the old shape (one unscoped scan on the plain client) returns 0
 * rows and raises nothing; the scoped client refuses the same scan; the worker
 * enumerates tenants, recomputes each contest inside its own tenant, and fixes
 * ranks in both tenants without crossing them.
 *
 * What it does not show: the interval, the GraphQL path, or anything about
 * contest metrics arriving from Kafka.
 */
import { getPrisma } from './src/prisma.js';
import { createIncentiveSweeper } from './src/lib/tenant-sweep.js';
import { createContestsService } from './src/services/contests.service.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';

const log = { info: () => {}, warn: () => {}, error: console.error } as any;
const prisma = getPrisma();
const scoped = createTenantScopedClient(prisma);
const sweep = await createIncentiveSweeper(log);
const contests = createContestsService(scoped as any, sweep as any);

const TENANTS = ['tenant-a', 'tenant-b'];

async function ranks(label: string) {
  for (const tenantId of TENANTS) {
    const rows = await runInTenantScope({ tenantId }, () =>
      scoped.contestEntry.findMany({ orderBy: { ownerId: 'asc' }, select: { ownerId: true, currentValue: true, rank: true } })
    );
    console.log(label, tenantId, JSON.stringify(rows.map((r: any) => [r.ownerId, String(r.currentValue), r.rank])));
  }
}

// RED A: the shape this replaces - one unscoped scan on the plain client. RLS is
// on and no tenant is bound, so the policies match nothing: 0 rows, no error.
const oldShape = await prisma.contest.findMany({
  take: 500,
  where: { isActive: true, endDate: { gte: new Date() } },
});
console.log('RED-A old-shape-unscoped-scan-rows', oldShape.length);

// RED B: the scoped client refuses the same scan outright.
try {
  await (scoped as any).contest.findMany({ take: 500, where: { isActive: true } });
  console.log('RED-B scoped-unscoped-scan NO THROW');
} catch (err) {
  console.log('RED-B scoped-unscoped-scan refused:', (err as Error).message.slice(0, 60));
}

// Put the ranks back to a wrong value so the tick has something to fix on every
// run. The update goes through the app role inside each tenant's own scope.
for (const tenantId of TENANTS) {
  await runInTenantScope({ tenantId }, () => scoped.contestEntry.updateMany({ data: { rank: 9 } }));
}

await ranks('BEFORE');
const recomputed = await contests.runContestWorkerTick();
console.log('RECOMPUTED', recomputed);
await ranks('AFTER');
process.exit(0);
