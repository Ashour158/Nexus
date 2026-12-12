/**
 * Proof: reporting-service's nightly pipeline-snapshot job, tenant by tenant.
 *
 * Run from services/reporting-service (copy this file in, run it, delete it), the
 * way the other proofs in this directory are run:
 *
 *   cp ../../scripts/proofs/reporting-snapshot.ts prove-snapshot.ts
 *   REPORTING_DATABASE_URL=postgresql://nexus_app@127.0.0.1:5432/nexus_reporting \
 *   SWEEPER_DATABASE_URL=postgresql://nexus_sweeper@127.0.0.1:5432/nexus_reporting \
 *     npx tsx prove-snapshot.ts
 *
 * The database must be built the production way: prisma migrate deploy, then
 * 20261210120200_app_role.sql, 20261210120000_tenant_isolation_rls.sql,
 * 20261212000000_sweeper_role.sql and 20261212230000_reporting_sweeper_grants.sql.
 * The tenant function migration must be applied AFTER the app role exists (or
 * re-applied), because its grant loop can only reach a role that is already there.
 *
 * What it shows: the old enumeration (six distinct-tenant scans on the bare client,
 * no tenant bound) returns no ids and raises nothing - the silent no-op that left
 * every nightly snapshot unwritten; the new enumeration returns both tenants; and
 * each tenant gets its own snapshot rows, written inside its own scope.
 *
 * What it does not cover: the 23:45 window check in the scheduler, the timer, or
 * the CRM endpoint's real response shape.
 */
import { createServer } from 'node:http';
import { getPrisma } from './src/prisma.js';
import { PrismaClient } from '../../node_modules/.prisma/reporting-client/index.js';
import { createReportingSweeper } from './src/lib/tenant-sweep.js';
import { enumerateSnapshotTenantIds, takeSnapshotNow } from './src/lib/snapshot.job.js';
import { runInTenantScope } from '@nexus/service-utils';

const log = { info: () => {}, warn: () => {}, error: console.error } as any;
const prisma = getPrisma();
const sweep = await createReportingSweeper(log);
// The bare client the job used to read through: no tenant binding at all.
const bare = new PrismaClient({ datasources: { db: { url: process.env.REPORTING_DATABASE_URL } } }) as any;

// RED: the shape this replaces - six distinct-tenant scans on the application
// client with no tenant bound. RLS matches nothing, so this returns nothing and
// raises nothing.
const oldIds = new Set<string>();
for (const rows of await Promise.all([
  bare.savedReport.findMany({ distinct: ['tenantId'], select: { tenantId: true } }),
  bare.reportDefinition.findMany({ distinct: ['tenantId'], select: { tenantId: true } }),
  bare.reportSchedule.findMany({ distinct: ['tenantId'], select: { tenantId: true } }),
  bare.dashboard.findMany({ distinct: ['tenantId'], select: { tenantId: true } }),
  bare.biSavedReport.findMany({ distinct: ['tenantId'], select: { tenantId: true } }),
  bare.pipelineSnapshot.findMany({ distinct: ['tenantId'], select: { tenantId: true } }),
])) for (const r of rows as Array<{ tenantId: string | null }>) if (r.tenantId) oldIds.add(r.tenantId);
console.log('RED old-enumeration-ids', JSON.stringify([...oldIds]));

// GREEN: the new enumeration.
const ids = await enumerateSnapshotTenantIds(sweep as any);
console.log('GREEN enumerated', JSON.stringify(ids));

// A stand-in CRM that answers the deals endpoint the snapshot job calls.
const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ data: [
    { id: 'd1', name: 'Deal one', stage: 'Proposal', value: 100, status: 'OPEN' },
    { id: 'd2', name: 'Deal two', stage: 'Negotiation', value: 250, status: 'OPEN' },
  ] }));
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as any).port;
process.env.CRM_SERVICE_URL = `http://127.0.0.1:${port}`;

for (const tenantId of ids) {
  await runInTenantScope({ tenantId }, () => takeSnapshotNow(prisma as any, tenantId));
}

for (const tenantId of ids) {
  const rows = await runInTenantScope({ tenantId }, () =>
    prisma.pipelineSnapshot.findMany({ select: { tenantId: true, stage: true, dealCount: true, totalValue: true } })
  );
  console.log('SNAPSHOT', tenantId, JSON.stringify(rows.map((r: any) => [r.tenantId, r.stage, r.dealCount, String(r.totalValue)])));
}
server.close();
process.exit(0);
