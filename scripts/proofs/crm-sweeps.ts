/**
 * Proof: the crm sweeps work at the policies posture, tenant by tenant.
 *
 * Run from services/crm-service (copy this file in, run it, delete it):
 *
 *   cp ../../scripts/proofs/crm-sweeps.ts prove-sweeps.ts
 *   APP_URL=postgresql://nexus_app:apppass@127.0.0.1:5432/nexus_sweep_crm npx tsx prove-sweeps.ts
 *
 * Database built the production way: services/crm-service `prisma migrate deploy`, then
 * `scripts/db/apply-rls.sh --database <url>=policies`. The policies posture is the point:
 * under role-only the services connect as the table owner, RLS does not bind them, and a
 * two-tenant proof would pass whether or not the sweep was ever fixed.
 *
 * What it shows, for the rotten-deal sweep:
 *   - RED: one tenant's pass with NO binding reports 0 and raises nothing - the sweep
 *     looks healthy having examined nothing, which is the defect;
 *   - GREEN: the same pass bound to that tenant finds its rotten deal and publishes
 *     exactly one event, carrying that tenant;
 *   - the other tenant's deal is untouched by that pass;
 *   - a full sweep() touches both tenants and publishes two events.
 *
 * Not covered: the Kafka consumer that reads these events, the other two crm sweeps
 * (stale-enrichment, ai/scoring), which have the same shape and are exercised by their
 * own unit tests rather than here.
 */
import { PrismaClient } from '../../node_modules/.prisma/crm-client/index.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { startRottenDealsPoller } from './src/lib/rotten-deals.poller.js';

const url = process.env.APP_URL;
if (!url) throw new Error('APP_URL is required (nexus_app on the policies database)');

const prisma = new PrismaClient({ datasources: { db: { url } } }) as any;

const published: Array<{ tenantId: string; dealId: string }> = [];
const producer = {
  publish: async (_topic: string, event: any) => {
    published.push({ tenantId: event.tenantId, dealId: event.payload.dealId });
  },
} as any;

// The scoped client is the one that binds: runInTenantScope sets the session variable for
// the scoped client's transaction, and the raw client's queries would run on a pooled
// connection with no app.current_tenant_id. The raw client is passed only so the sweep can
// call nexus_active_tenants.
const scoped = createTenantScopedClient(prisma) as any;
const poller = startRottenDealsPoller(scoped, producer, {
  intervalMs: 24 * 60 * 60 * 1000,
  rawPrisma: prisma,
});

async function main() {

  // RED: tenant A's pass with no binding. The explicit tenantId predicate is there, the
  // policy is not satisfied, and the query returns nothing - silently.
  let unbound = -1;
  try {
    unbound = await poller.runOnce('tenant-a');
  } catch (err) {
    console.log('RED unbound-pass refused:', (err as Error).message.slice(0, 60));
  }
  console.log('RED unbound-pass-rotten', unbound, 'published', published.length);

  // GREEN: the same pass, bound.
  const bound = await runInTenantScope({ tenantId: 'tenant-a' }, () => poller.runOnce('tenant-a'));
  console.log('GREEN bound-pass-rotten', bound, 'published', JSON.stringify(published));

  // CONTROL: the deliberate break. One read bypassing the scoped client is enough to
  // turn the proof red, which is the only thing that makes the green above mean anything.
  const bypassed = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
    prisma.deal.findMany({ where: { tenantId: 'tenant-a' }, select: { id: true } })
  );
  console.log('CONTROL raw-client-read-rows', bypassed.length, '(0 means the scoped client is what binds)');

  // GREEN: a full sweep reaches both tenants, one event each.
  published.length = 0;
  const swept = await poller.sweep();
  console.log('GREEN sweep-rotten', swept, 'tenants', JSON.stringify([...new Set(published.map((p) => p.tenantId))].sort()));

  poller.stop();
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error('proof failed:', err);
  await prisma.$disconnect();
  process.exit(1);
});
