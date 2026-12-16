import { PrismaClient } from '../../../node_modules/.prisma/planning-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';
import { AsyncLocalStorage } from 'node:async_hooks';

export const tenantAls = new AsyncLocalStorage<{ tenantId: string }>();

export type PlanningPrisma = ReturnType<typeof buildPrisma>;

function buildPrisma() {
  const base = new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.PLANNING_DATABASE_URL }),
      },
    },
    log: ['error', { emit: 'event', level: 'query' }],
  });
  attachSlowQueryLog(base as any, 'planning-service');
  // Every query runs inside a transaction that binds `app.current_tenant_id`, so the
  // policies have something to match. ForecastReview has no tenantId column and is no
  // longer skipped: it inherits its tenant through ForecastSubmission by policy
  // (prisma/migrations/20261212220000_forecast_review_inherits_tenant).
  return createTenantScopedClient(base as any, { onMissingTenant: 'throw' }) as unknown as typeof base;
}

let prisma: PlanningPrisma | null = null;

export function getPrisma(): PlanningPrisma {
  if (!prisma) {
    prisma = buildPrisma();
  }
  return prisma;
}
