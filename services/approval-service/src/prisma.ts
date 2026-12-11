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
 * The escalation sweep is the one caller that must read across tenants. It does
 * not use this client; it builds its own with `createCrossTenantClient` in
 * services/escalation.worker.ts, so the escape is one file with a declared table
 * list rather than a flag any query can set.
 */
const scope = (base: PrismaClient) => createTenantScopedClient(base, { onMissingTenant: 'throw' });

/**
 * Build a client from an explicit URL. The escalation worker passes this to
 * `createCrossTenantClient`, which reads `SWEEPER_DATABASE_URL` itself and calls
 * back here; nothing else in the service builds a client from a URL it did not
 * derive from `APPROVAL_DATABASE_URL`.
 */
export const createApprovalClient = (url: string): PrismaClient =>
  new PrismaClient({ datasources: { db: { url } } });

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
