import { PrismaClient } from '../../../node_modules/.prisma/data-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type DataPrisma = PrismaClient;

let prisma: DataPrisma | null = null;

export function getPrisma(): DataPrisma {
  if (!prisma) {
    const base = new PrismaClient({
      datasources: {
        db: {
          url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.DATA_DATABASE_URL }),
        },
      },
      log: ['error'],
    });
    // Every query runs inside a transaction that binds `app.current_tenant_id`, so
    // the policies have something to match. The two sweeps read their candidates
    // through the sweeper client instead (lib/tenant-sweep.ts).
    prisma = createTenantScopedClient(base as any, { onMissingTenant: 'throw' }) as unknown as DataPrisma;
  }
  return prisma;
}
