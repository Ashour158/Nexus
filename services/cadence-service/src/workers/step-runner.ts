import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import type { CadencePrisma } from '../prisma.js';
import { createQueueService, type DueExecution } from '../services/queue.service.js';

/**
 * The step runner.
 *
 * It used to be the one thing in this service that saw every tenant: it read the
 * due executions through a sweeper-role client, then did the work inside each
 * tenant's scope. The enumeration is now a tenant walk like the rest of the fleet -
 * `nexus_active_tenants('CadenceEnrollment')` lists tenants through the parent (executions have no tenantId), and
 * each tenant's due executions are read inside that tenant's own scope, on the
 * tenant-scoped client. No sweeper role, no cross-tenant client, no raw SQL from
 * this file.
 *
 * The queue service still binds a tenant per execution before it touches anything,
 * so a step can only ever be advanced inside the scope of the tenant that owns it.
 */
export async function startStepRunner(
  prisma: CadencePrisma,
  producer: NexusProducer,
  // Kept in the signature so callers do not change shape; the sweep no longer
  // builds a client whose startup it would log.
  _log: { info: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }
) {
  // Which tenants have work is the only question a worker cannot ask inside a
  // tenant, and nexus_active_tenants answers it with ids and nothing else.
  const sweepDue = async (): Promise<DueExecution[]> => {
    const tenants = await activeTenants(rawClientOf(prisma), 'CadenceEnrollment');
    const due: DueExecution[] = [];
    for (const tenantId of tenants) {
      const rows = await runInTenantScope({ tenantId }, () =>
        prisma.stepExecution.findMany({
          where: { status: 'PENDING', scheduledAt: { lte: new Date() },
            enrollment: { tenantId, status: 'ACTIVE', cadence: { isActive: true } } },
          select: { id: true },
          orderBy: { scheduledAt: 'asc' },
          take: 100,
        })
      );
      for (const row of rows) due.push({ executionId: row.id, tenantId });
    }
    return due;
  };

  const queue = createQueueService(prisma, producer, sweepDue);
  return { queue, stop: queue.startQueueWorker() };
}
