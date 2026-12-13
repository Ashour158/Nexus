/**
 * Proof: the daily forecast-snapshot sweep works tenant by tenant, at the policies posture.
 *
 * Run from services/planning-service (copy this file in, run it, delete it):
 *
 *   cp ../../scripts/proofs/planning-snapshot-sweep.ts prove-snapshot.ts
 *   APP_URL=postgresql://nexus_app:apppass@127.0.0.1:5432/<db> npx tsx prove-snapshot.ts
 *
 * What it shows:
 *   RED     snapshotAll with no tenant bound reads 0 aggregates and reports success -
 *           the silent no-op the cross-tenant wrapper used to hide.
 *   GREEN   the same snapshot bound to tenant A captures tenant A's aggregate only.
 *   CONTROL a raw-client read inside the same scope returns 0 rows, so the green is the
 *           scoped client binding.
 *   GREEN   the full sweep captures both tenants.
 */
import { PrismaClient } from '../../node_modules/.prisma/planning-client/index.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { createForecastRollupService } from './src/services/forecast-rollup.service.js';

const url = process.env.APP_URL;
if (!url) throw new Error('APP_URL is required');

const raw: any = new PrismaClient({ datasources: { db: { url } } });
const scoped: any = createTenantScopedClient(raw);

async function main() {
  const rollup: any = createForecastRollupService(scoped);

  try {
    const unbound = await rollup.snapshotAll(new Date());
    console.log('RED unbound-snapshot', JSON.stringify(unbound));
  } catch (err) {
    console.log('RED unbound-snapshot refused:', (err as Error).message.slice(0, 70));
  }

  const bound = await runInTenantScope({ tenantId: 'tenant-a' }, () => rollup.snapshotAll(new Date(), 'tenant-a'));
  console.log('GREEN bound-snapshot-tenant-a', JSON.stringify(bound));

  const rawRows = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
    raw.forecastAggregate.findMany({ select: { id: true } })
  );
  console.log('CONTROL raw-client-read-rows', rawRows.length);

  // The same loop the poller's tick runs: ids from nexus_active_tenants, one bound
  // snapshot per tenant.
  const tenants = await raw.$queryRawUnsafe(`SELECT tenant_id FROM nexus_active_tenants('ForecastAggregate') ORDER BY 1`);
  let owners = 0;
  let teams = 0;
  for (const row of tenants as Array<{ tenant_id: string }>) {
    const res = await runInTenantScope({ tenantId: row.tenant_id }, () => rollup.snapshotAll(new Date(), row.tenant_id));
    owners += res.owners;
    teams += res.teams;
  }
  console.log('GREEN sweep-captured', JSON.stringify({ owners, teams, tenants: (tenants as any[]).length }));

  for (const tenantId of ['tenant-a', 'tenant-b']) {
    const rows = await runInTenantScope({ tenantId }, () =>
      scoped.forecastSnapshot.findMany({ select: { id: true } })
    );
    console.log('GREEN snapshots', tenantId, rows.length);
  }

  await raw.$disconnect();
}

main().catch(async (err) => { console.error('proof failed:', err); await raw.$disconnect(); process.exit(1); });
