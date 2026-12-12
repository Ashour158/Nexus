import { PrismaClient } from '../../../../node_modules/.prisma/cadence-client/index.js';
import { createCrossTenantClient } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import type { CadencePrisma } from '../prisma.js';
import { createQueueService, type DueExecution } from '../services/queue.service.js';

/**
 * The step runner.
 *
 * It is the one thing in this service that must see every tenant: it has to find the
 * step executions that are due, and a tenant-scoped query cannot ask that question
 * because a worker has no tenant bound. It reads through nexus_sweeper, which holds
 * SELECT on exactly two tables, and it reads two columns: the execution id and the
 * tenant that owns it. Every read and write that follows runs inside that tenant's
 * scope through the tenant-scoped client, so the policies decide.
 *
 * tenant-binding: cross-tenant the step runner must find due executions across all tenants before it can scope any of them
 *
 * This file is the service's declared cross-tenant construction site. The sweep is a
 * raw SELECT because the client it runs on is the sweeper role's, not Prisma's: it is
 * the only handle that can answer "which tenants have work".
 */
export async function startStepRunner(
  prisma: CadencePrisma,
  producer: NexusProducer,
  log: { info: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }
) {
  const sweeper = await createCrossTenantClient(
    (url) => new PrismaClient({ datasources: { db: { url } } }),
    {
      purpose: 'cadence step runner finds the step executions that are due, across all tenants',
      tables: [
        { table: 'StepExecution', privileges: ['SELECT'] },
        { table: 'CadenceEnrollment', privileges: ['SELECT'] },
      ],
      log,
    }
  );

  const sweepDue = async (): Promise<DueExecution[]> =>
    sweeper.$queryRawUnsafe<DueExecution[]>(
      `SELECT e."id" AS "executionId", en."tenantId" AS "tenantId"
         FROM "StepExecution" e
         JOIN "CadenceEnrollment" en ON en."id" = e."enrollmentId"
        WHERE e."status" = 'PENDING' AND e."scheduledAt" <= now()
        ORDER BY e."scheduledAt" ASC
        LIMIT 100`
    );

  const queue = createQueueService(prisma, producer, sweepDue);
  return { queue, stop: queue.startQueueWorker() };
}
