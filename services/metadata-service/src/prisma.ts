import { PrismaClient } from '../../../node_modules/.prisma/metadata-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

/** The production base client: one pool per process, URL from the environment. */
function defaultCreateBase(): PrismaClient {
  return new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.METADATA_DATABASE_URL }),
      },
    },
  });
}

/**
 * Prisma client for metadata-service, tenant-bound.
 *
 * Until this change the tenant was a WHERE clause injected by
 * `createTenantPrismaExtension`, which the database cannot see: any query that
 * walked past the extension read across tenants and returned rows. The client
 * below opens a transaction, binds `app.current_tenant_id` in it, and runs the
 * operation there, so the policy decides. With no tenant in scope it refuses
 * rather than running unscoped.
 *
 * The old client also carried `skipModels: new Set(['DuplicateRecord'])`,
 * because that table has no `tenantId` column and the extension would have
 * injected a filter on a column that does not exist. The scoped client injects
 * nothing, so the skip has no meaning here and is gone. What replaces it is a
 * policy that derives the tenant through the parent -
 * `20261212130000_duplicate_record_inherits_tenant`, the same shape
 * crm-service already ships for the same table - because a table with no policy
 * under RLS reads as empty rather than as everything, and a silent empty
 * duplicate list is its own defect.
 *
 * `createBase` exists so the binding can be tested without a database; nothing
 * in production passes it.
 */
export function createMetadataPrisma(createBase: () => PrismaClient = defaultCreateBase): PrismaClient {
  const base = createBase();
  // The exported type stays PrismaClient: callers keep the exact Prisma types,
  // and the scoped client is a structural superset at runtime.
  return createTenantScopedClient(base, { onMissingTenant: 'throw' }) as unknown as PrismaClient;
}

export type MetadataPrisma = PrismaClient;
