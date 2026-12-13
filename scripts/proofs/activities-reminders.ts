/**
 * Proof: the reminder sweep works tenant by tenant, at the policies posture.
 *
 * Run from services/activities-service (copy this file in, run it, delete it):
 *
 *   cp ../../scripts/proofs/activities-reminders.ts prove-reminders.ts
 *   APP_URL=postgresql://nexus_app:apppass@127.0.0.1:5432/<db> npx tsx prove-reminders.ts
 *
 * Database built the production way: prisma migrate deploy, then
 * apply-rls.sh --database <url>=policies.
 *
 * What it shows:
 *   RED     one tenant's pass with no binding reports 0 and raises nothing (the poller
 *           catches the refusal), which is the defect: a healthy-looking no-op.
 *   GREEN   the same pass bound to tenant A reminds exactly its own activity.
 *   CONTROL a read through the raw client inside the same scope returns 0 rows, so the
 *           green is the scoped client binding and not the state of the table.
 *   GREEN   a full sweep reaches both tenants.
 */
import { PrismaClient } from '../../node_modules/.prisma/activities-client/index.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { startRemindersPoller } from './src/lib/reminders.poller.js';

const url = process.env.APP_URL;
if (!url) throw new Error('APP_URL is required');

const raw: any = new PrismaClient({ datasources: { db: { url } } });
const scoped: any = createTenantScopedClient(raw);

async function main() {
  const published: Array<{ tenantId: string }> = [];
  const producer = { publish: async (_t: string, e: any) => { published.push({ tenantId: e.tenantId ?? e.payload?.tenantId }); } } as any;
  const poller: any = startRemindersPoller(scoped, producer, { rawPrisma: raw, intervalMs: 24 * 60 * 60 * 1000, leadMs: 60 * 60 * 1000 });

  const unbound = await poller.runOnce('tenant-a');
  console.log('RED unbound-pass', JSON.stringify(unbound), 'published', published.length);

  const bound = await runInTenantScope({ tenantId: 'tenant-a' }, () => poller.runOnce('tenant-a'));
  console.log('GREEN bound-pass', JSON.stringify(bound), 'published', published.length);

  const rawRead = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
    raw.activity.findMany({ where: { tenantId: 'tenant-a' }, select: { id: true } })
  );
  console.log('CONTROL raw-client-read-rows', rawRead.length);

  // The bound pass stamped tenant A's reminder, so the full sweep now has only tenant B's
  // activity left to remind: 1, and that 1 is the other tenant, which is what makes this a
  // cross-tenant check rather than a repeat of the pass above.
  const swept = await poller.sweep();
  console.log('GREEN sweep-after-tenant-a-reminded', JSON.stringify(swept));
  poller.stop();
  await raw.$disconnect();
}

main().catch(async (err) => { console.error('proof failed:', err); await raw.$disconnect(); process.exit(1); });
