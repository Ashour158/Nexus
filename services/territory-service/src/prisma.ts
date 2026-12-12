import { PrismaClient } from '../../../node_modules/.prisma/territory-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { attachSlowQueryLog } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type TerritoryPrisma = PrismaClient & { $read: PrismaClient };

/** The production base client: one pool per process, URL from the environment. */
function defaultCreateBase(): TerritoryPrisma {
  const base = createPrismaClientWithReplicas(
    (url: string) =>
      new PrismaClient({
        datasources: { db: { url } },
        log: ['error'],
      }),
    { connectionLimit: 5, poolTimeout: 10 }
  );
  attachSlowQueryLog(base as any, 'territory-service');
  return base as unknown as TerritoryPrisma;
}

/**
 * Prisma client for territory-service, tenant-bound.
 *
 * The tenant used to be a WHERE clause injected by `createTenantPrismaExtension`
 * from a service-local AsyncLocalStorage, which the database cannot see and
 * which no consumer ever filled. The scoped client opens a transaction, binds
 * `app.current_tenant_id` in it and runs the operation there, so the policy is
 * what decides; with no tenant in scope it refuses rather than running unscoped.
 *
 * `skipModels: ['TerritoryRule']` went with the extension: the scoped client
 * injects nothing per model, so there is nothing to skip. TerritoryRule carries
 * no tenantId of its own and is a child of Territory, so its rows are governed
 * by the derived policy in
 * prisma/migrations/20261212140000_territory_rule_inherits_tenant.
 *
 * `createBase` exists so the binding can be tested without a database.
 */
export function createTerritoryPrisma(createBase: () => TerritoryPrisma = defaultCreateBase): TerritoryPrisma {
  return createTenantScopedClient(createBase() as any, { onMissingTenant: 'throw' }) as unknown as TerritoryPrisma;
}

let prisma: TerritoryPrisma | null = null;

export function getPrisma(): TerritoryPrisma {
  if (!prisma) {
    prisma = createTerritoryPrisma();
  }
  return prisma;
}

/**
 * A plain client for the health probe.
 *
 * `checkDatabase` runs `SELECT 1` with no tenant, which the scoped client refuses by
 * design; handing the probe the scoped client reports the database down on a healthy
 * service. The probe reads nothing, so it needs no tenant.
 */
let pingClient: { $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> } | null = null;

export function getPingClient() {
  if (!pingClient) {
    pingClient = defaultCreateBase() as any;
  }
  return pingClient;
}
