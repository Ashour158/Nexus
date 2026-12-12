/**
 * Proof: audit-consumer writes and reads the audit trail tenant by tenant.
 *
 * Run from services/audit-consumer (copy this file in, run it, delete it):
 *
 *   cp ../../scripts/proofs/audit-consumer.ts prove-audit.ts
 *   AUDIT_DATABASE_URL=postgresql://nexus_app@127.0.0.1:5432/nexus_audit npx tsx prove-audit.ts
 *
 * Database built the production way: prisma migrate deploy, then
 * 20261210120200_app_role.sql and 20261210120000_tenant_isolation_rls.sql.
 *
 * What it shows: the shape the consumer used (bare client, no tenant bound) reads 0
 * rows and raises nothing; the same work bound to the event's tenant writes and reads
 * only that tenant's row; a cross-tenant read by id returns null; and an unbound read
 * on the scoped client is refused rather than returning everything.
 *
 * What it does not cover: the Kafka path, the internal route's HTTP surface, or the
 * append-only trigger on AuditLog.
 */
import { PrismaClient } from '../../node_modules/.prisma/audit-consumer-client/index.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';

const bare = new PrismaClient({ datasources: { db: { url: process.env.AUDIT_DATABASE_URL } } }) as any;
const scoped = createTenantScopedClient(bare) as any;

// RED: the shape the consumer used - one write and one read on the bare client, no
// tenant bound. RLS matches nothing: the idempotency check sees no rows and the read
// returns nothing, both without raising.
const oldRead = await bare.auditLog.findMany({});
console.log('RED old-shape-read-rows', oldRead.length);

// GREEN: the same work, bound to each event's own tenant, exactly as the consumer does.
for (const [tenantId, id] of [['tenant-a', 'ev-a'], ['tenant-b', 'ev-b']] as const) {
  await runInTenantScope({ tenantId }, () =>
    scoped.auditLog.create({
      data: {
        id, tenantId, actorId: 'actor-1', actorType: 'USER', action: 'deal.updated',
        resource: 'deal', timestamp: new Date(), correlationId: null,
      },
    })
  );
}

// Idempotency inside the same binding: a second write of ev-a is visible to the check.
const seenAgain = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
  scoped.auditLog.findUnique({ where: { id: 'ev-a' }, select: { id: true } })
);
console.log('GREEN idempotency-check-found', JSON.stringify(seenAgain));

for (const tenantId of ['tenant-a', 'tenant-b']) {
  const rows = await runInTenantScope({ tenantId }, () => scoped.auditLog.findMany({ select: { id: true, tenantId: true } }));
  console.log('GREEN tenant', tenantId, JSON.stringify(rows));
}

// A tenant asking for the other tenant's row by id gets nothing.
const crossed = await runInTenantScope({ tenantId: 'tenant-a' }, () =>
  scoped.auditLog.findUnique({ where: { id: 'ev-b' }, select: { id: true } })
);
console.log('GREEN cross-tenant-read', JSON.stringify(crossed));

// Unbound read on the scoped client refuses rather than returning everything.
try {
  await scoped.auditLog.findMany({});
  console.log('GREEN unbound-read NO THROW');
} catch (err) {
  console.log('GREEN unbound-read refused:', (err as Error).message.slice(0, 60));
}
process.exit(0);
