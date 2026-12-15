import { PrismaClient } from '../../../node_modules/.prisma/reporting-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type ReportingPrisma = PrismaClient;

let prisma: ReportingPrisma | null = null;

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
  }
  return prisma;
}

/**
 * The request-path client. Every query it issues runs inside a transaction that has already
 * executed `set_config('app.current_tenant_id', <tenant>, true)`, which is the setting the row
 * level security policies read. With no tenant in scope it throws instead of querying unscoped
 * (packages/service-utils/src/tenant-scope.ts).
 *
 * The plain client above stays for the background sweeps, which have to find which tenants have
 * work before any one of them can be bound.
 */
let scoped: ReportingPrisma | null = null;

export function getScopedPrisma(): ReportingPrisma {
  if (!scoped) scoped = createTenantScopedClient(getPrisma());
  return scoped;
}
