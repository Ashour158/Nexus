import { PrismaClient } from '../../../node_modules/.prisma/integration-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type IntegrationPrisma = PrismaClient;

/** The production base client: one pool per process, URL from the environment. */
function defaultCreateBase(): PrismaClient {
  const base = new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({
          connectionLimit: 5,
          poolTimeout: 10,
          databaseUrl: process.env.INTEGRATION_DATABASE_URL,
        }),
      },
    },
    log: ['error', { emit: 'event', level: 'query' }],
  });
  attachSlowQueryLog(base as any, 'integration-service');
  return base;
}

/**
 * Prisma client for integration-service, tenant-bound.
 *
 * The tenant used to be a WHERE clause injected by `createTenantPrismaExtension` from
 * `alsStore`. The scoped client opens a transaction, binds `app.current_tenant_id` in it
 * and runs the operation there, so the policy is what decides; with no tenant in scope it
 * refuses rather than running unscoped.
 *
 * The public API surface is the exception: an API token arrives with no JWT, so the
 * lookup that turns a token into a tenant runs through a pin (api-tokens/store.ts) on the
 * raw client, and everything after it runs in the tenant the token names.
 */
export function createIntegrationPrisma(
  createBase: () => PrismaClient = defaultCreateBase
): IntegrationPrisma {
  return createTenantScopedClient(createBase() as any, {
    onMissingTenant: 'throw',
  }) as unknown as IntegrationPrisma;
}

/** The raw client a pin runs on: no tenant to bind, the policy limits the read. */
export function createIntegrationRawClient(
  createBase: () => PrismaClient = defaultCreateBase
): PrismaClient {
  return createBase();
}
