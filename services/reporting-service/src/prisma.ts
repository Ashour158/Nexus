import { PrismaClient } from '../../../node_modules/.prisma/reporting-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

/**
 * The service's client type. The value is the tenant-scoped proxy: every query runs
 * inside a transaction that binds `app.current_tenant_id`, so the policies have
 * something to match. The type stays the plain client so every call site keeps its
 * model types.
 */
export type ReportingPrisma = PrismaClient;

let prisma: ReportingPrisma | null = null;
let scoped: ReportingPrisma | null = null;

export function getPrisma(): ReportingPrisma {
  if (!prisma) {
    prisma = new PrismaClient({
      datasources: {
        db: {
          url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.REPORTING_DATABASE_URL }),
        },
      },
      log: ['error', { emit: 'event', level: 'query' }],
    });
    attachSlowQueryLog(prisma as any, 'reporting-service');
    scoped = createTenantScopedClient(prisma as any, { onMissingTenant: 'throw' }) as unknown as ReportingPrisma;
  }
  return scoped!;
}
