import { PrismaClient } from '../../../node_modules/.prisma/approval-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

/**
 * The tenant binding for approval-service.
 *
 * The client is built once and wrapped once, so every query runs inside a
 * transaction that has already set `app.current_tenant_id`. A query with no tenant
 * in scope refuses rather than running unscoped: this service decides who may
 * approve what, and a query that matched nothing used to look exactly like an
 * empty queue.
 *
 * The escalation sweep does not read across tenants: it asks
 * `nexus_active_tenants('ApprovalRequest')` which tenants have work, then runs
 * each tenant's pass inside that tenant's scope through this client. There is no
 * second client in the service and no query here that can reach another tenant.
 */
const scope = (base: PrismaClient) => createTenantScopedClient(base, { onMissingTenant: 'throw' });

export type ApprovalPrisma = ReturnType<typeof scope>;

let prisma: ApprovalPrisma | null = null;
let health: PrismaClient | null = null;

/**
 * The health probe's own client. A health check has no tenant, so it must not go
 * through the bound client; this is the only client in the service that is
 * deliberately unscoped, and it is used for nothing else.
 */
export function getHealthPrisma(): PrismaClient {
  if (!health) {
    health = new PrismaClient({
      datasources: {
        db: {
          url: buildDatabaseUrl({ connectionLimit: 2, poolTimeout: 10, databaseUrl: process.env.APPROVAL_DATABASE_URL }),
        },
      },
    });
  }
  return health;
}

export function getPrisma(): ApprovalPrisma {
  if (!prisma) {
    const base = new PrismaClient({
      datasources: {
        db: {
          url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.APPROVAL_DATABASE_URL }),
        },
      },
      log: ['error', { emit: 'event', level: 'query' }],
    });
    attachSlowQueryLog(base as any, 'approval-service');
    prisma = scope(base);
  }
  return prisma;
}
