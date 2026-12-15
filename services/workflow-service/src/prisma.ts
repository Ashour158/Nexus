import { PrismaClient } from '../../../node_modules/.prisma/workflow-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { attachSlowQueryLog } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type WorkflowPrisma = PrismaClient & { $read: PrismaClient };

export function createWorkflowPrisma(): WorkflowPrisma {
  return createPrismaClientWithReplicas(
    (url: string) => {
      const client = new PrismaClient({
        datasources: { db: { url } },
        log: [{ emit: 'event', level: 'query' }],
      });
      attachSlowQueryLog(client as any, 'workflow-service');
      return client;
    },
    { connectionLimit: 5, poolTimeout: 10 }
  );
}

/**
 * The request-path client: every query runs in a transaction that has already bound
 * `app.current_tenant_id`, the setting the RLS policies read, and throws with nothing bound
 * (packages/service-utils/src/tenant-scope.ts). The plain client above stays for the sweeps and
 * the tenant-less boot path.
 */
export function createScopedWorkflowPrisma(client: WorkflowPrisma): WorkflowPrisma {
  return createTenantScopedClient(client);
}
