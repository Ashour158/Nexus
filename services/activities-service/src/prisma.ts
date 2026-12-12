import { PrismaClient } from '../../../node_modules/.prisma/activities-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export function createActivitiesPrisma() {
  const base = new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.ACTIVITIES_DATABASE_URL }),
      },
    },
    log: [{ emit: 'event', level: 'query' }],
  });
  attachSlowQueryLog(base as any, 'activities-service');
  // Every query runs inside a transaction that binds `app.current_tenant_id`, so the
  // policies have something to match. EmailMessage has no tenantId column and is not
  // skipped any more: it inherits its tenant through EmailThread by policy
  // (prisma/migrations/20261212240000_email_message_inherits_tenant).
  return createTenantScopedClient(base as any, { onMissingTenant: 'throw' }) as unknown as PrismaClient;
}

export type ActivitiesPrisma = PrismaClient;
