/**
 * Proof: the webhook delivery drain claims and delivers tenant by tenant, at the policies
 * posture, and the claim cannot happen on an unbound connection.
 *
 * Run from services/integration-service (copy this file in, run it, delete it):
 *
 *   cp ../../scripts/proofs/integration-webhook-drain.ts prove-drain.ts
 *   APP_URL=postgresql://nexus_app:apppass@127.0.0.1:5432/nexus_sweep_int npx tsx prove-drain.ts
 *
 * Database built the production way: prisma migrate deploy, then
 * `scripts/db/apply-rls.sh --database <url>=policies` (reported tenant_isolation bound to
 * nexus_app 8/8, granted to PUBLIC 0).
 *
 * What it shows:
 *   RED     a claim (conditional UPDATE) through the RAW client inside a tenant scope
 *           affects 0 rows: under policies, with no app.current_tenant_id on that
 *           connection, RLS matches nothing and the claim silently does nothing. That is
 *           the failure mode that would leave the drain reading the queue and never
 *           claiming anything.
 *   GREEN   the drain bound to tenant A claims exactly its own delivery and leaves the
 *           other tenant's row untouched.
 *   CONTROL the same raw-client claim after the drain still affects 0 rows, so the green
 *           is the scoped client and not the state of the table.
 *
 * Not covered: the HTTP delivery itself (the target is a reserved TLD, so the send fails
 * and the row moves to RETRYING, which is the expected outcome here), and the Kafka path
 * that enqueues deliveries.
 */
import { createHash } from 'node:crypto';
import { PrismaClient } from '../../node_modules/.prisma/integration-client/index.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { createWebhooksService } from './src/services/webhooks.service.js';

const url = process.env.APP_URL;
if (!url) throw new Error('APP_URL is required (nexus_app on the policies database)');

const raw: any = new PrismaClient({ datasources: { db: { url } } });
const scoped: any = createTenantScopedClient(raw);
const crypto = { createHmac: (alg: string, key: string) => createHash(alg === 'sha256' ? 'sha256' : 'sha256').update(key) } as any;
const webhooks: any = createWebhooksService({ prisma: scoped, raw, crypto });

async function main() {
  // RED: claim through the raw client, tenant only in scope.
  const rawClaim = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
    raw.webhookDelivery.updateMany({
      where: { id: 'del-a', status: { in: ['PENDING', 'RETRYING'] } },
      data: { lockedBy: 'raw-probe' },
    })
  );
  console.log('RED raw-client-claim-rows', rawClaim.count);

  // GREEN: the drain bound to tenant A.
  const delivered = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
    webhooks.processDeliveryQueue(25, 'tenant-a')
  );
  // The send itself fails on purpose (example.invalid), so the return value counts only
  // successful deliveries and is 0 here. The claim is what this proof is about, so read
  // the rows back: tenant A's delivery must carry the claim, tenant B's must not.
  for (const tenantId of ['tenant-a', 'tenant-b']) {
    const rows = await runInTenantScope({ tenantId }, () =>
      scoped.webhookDelivery.findMany({ select: { id: true, attemptCount: true, lockedBy: true } })
    );
    console.log('GREEN rows', tenantId, JSON.stringify(rows));
  }
  console.log('GREEN bound-drain-delivered', delivered);

  // CONTROL: the raw claim still cannot touch the row.
  const rawClaimAfter = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
    raw.webhookDelivery.updateMany({
      where: { id: 'del-a' },
      data: { lockedBy: 'raw-probe-2' },
    })
  );
  console.log('CONTROL raw-client-claim-rows', rawClaimAfter.count);

  await raw.$disconnect();
}

main().catch(async (err) => {
  console.error('proof failed:', err);
  await raw.$disconnect();
  process.exit(1);
});
