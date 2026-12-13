import { PrismaClient } from '../../../node_modules/.prisma/cadence-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type CadencePrisma = PrismaClient;

/** The production base client: one pool per process, URL from the environment. */
function defaultCreateBase(): PrismaClient {
  const base = new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({
          connectionLimit: 5,
          poolTimeout: 10,
          databaseUrl: process.env.CADENCE_DATABASE_URL,
        }),
      },
    },
    log: ['error', { emit: 'event', level: 'query' }],
  });
  attachSlowQueryLog(base as any, 'cadence-service');
  return base;
}

/**
 * Prisma client for cadence-service, tenant-bound.
 *
 * The tenant used to be a WHERE clause injected by `createTenantPrismaExtension`
 * from a service-local AsyncLocalStorage, which the database cannot see. The scoped
 * client opens a transaction, binds `app.current_tenant_id` in it and runs the
 * operation there, so the policy is what decides; with no tenant in scope it refuses
 * rather than running unscoped.
 *
 * `skipModels: ['CadenceStep', 'StepExecution']` went with the extension. Those two
 * carry no tenantId of their own and are children of a template and an enrollment, so
 * their rows are governed by the derived policies in
 * prisma/migrations/20261212150000_child_tables_inherit_tenant - and this conversion
 * is what makes those policies live, because it binds the setting they read.
 *
 * `createBase` exists so the binding can be tested without a database.
 */
export function createCadencePrisma(createBase: () => PrismaClient = defaultCreateBase): CadencePrisma {
  return createTenantScopedClient(createBase() as any, { onMissingTenant: 'throw' }) as unknown as CadencePrisma;
}

let prisma: CadencePrisma | null = null;

export function getPrisma(): CadencePrisma {
  if (!prisma) {
    prisma = createCadencePrisma();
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
let pingClient: PrismaClient | null = null;

export function getPingClient(): PrismaClient {
  if (!pingClient) {
    pingClient = defaultCreateBase();
  }
  return pingClient;
}
