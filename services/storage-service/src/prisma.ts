import { PrismaClient } from '../../../node_modules/.prisma/storage-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type StoragePrisma = PrismaClient;

/**
 * The tenant binding. Every model and raw query runs inside a transaction that
 * has already executed `set_config('app.current_tenant_id', <tenant>, true)`,
 * which is the setting the row level security policies read. With no tenant in
 * scope the client refuses the query instead of running it unscoped.
 *
 * The type is unchanged, so call sites do not move: the binding lives at the
 * client, not at the query.
 */
export function createStoragePrisma(): StoragePrisma {
  const base = new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.STORAGE_DATABASE_URL }),
      },
    },
  });
  return createTenantScopedClient(base, { onMissingTenant: 'throw' });
}
