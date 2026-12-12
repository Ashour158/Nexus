import { PrismaClient } from '../../../node_modules/.prisma/campaign-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type CampaignPrisma = PrismaClient;

/** The production base client: one pool per process, URL from the environment. */
function defaultCreateBase(): PrismaClient {
  const base = new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.CAMPAIGN_DATABASE_URL }),
      },
    },
    log: ['error', { emit: 'event', level: 'query' }],
  });
  attachSlowQueryLog(base as any, 'campaign-service');
  return base;
}

/**
 * Prisma client for campaign-service, tenant-bound.
 *
 * The tenant used to be a WHERE clause injected by `createTenantPrismaExtension`,
 * which the database cannot see. The scoped client opens a transaction, binds
 * `app.current_tenant_id` in it and runs the operation there, so the policy is
 * what decides; with no tenant in scope it refuses rather than running unscoped.
 *
 * `skipModels: ['OutboxMessage']` went with the extension. The outbox writer
 * issues raw SQL through the ambient transaction rather than a delegate, so
 * nothing needed to skip it, and a skip list on a client that injects nothing
 * has no meaning.
 *
 * `createBase` exists so the binding can be tested without a database.
 */
export function createCampaignPrisma(createBase: () => PrismaClient = defaultCreateBase): CampaignPrisma {
  return createTenantScopedClient(createBase(), { onMissingTenant: 'throw' });
}

let prisma: CampaignPrisma | null = null;

export function getPrisma(): CampaignPrisma {
  if (!prisma) {
    prisma = createCampaignPrisma();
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
