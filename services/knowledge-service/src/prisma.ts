import { PrismaClient } from '../../../node_modules/.prisma/knowledge-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type KnowledgePrisma = PrismaClient;

/** The production base client: one pool per process, URL from the environment. */
function defaultCreateBase(): PrismaClient {
  const base = new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({
          connectionLimit: 5,
          poolTimeout: 10,
          databaseUrl: process.env.KNOWLEDGE_DATABASE_URL,
        }),
      },
    },
    log: ['error', { emit: 'event', level: 'query' }],
  });
  attachSlowQueryLog(base as any, 'knowledge-service');
  return base;
}

/**
 * Prisma client for knowledge-service, tenant-bound.
 *
 * This service had a bare client - no extension, no scope - so every tenant filter in
 * it was a WHERE clause written by hand, and the hand-written full-text queries in
 * services/knowledge.service.ts were the only thing keeping a search inside one
 * tenant. The scoped client opens a transaction, binds `app.current_tenant_id` in it
 * and runs the operation there, so the policy is what decides; with no tenant in scope
 * it refuses rather than running unscoped. The raw queries go through the same
 * transaction, so they are covered by the same policy.
 *
 * `createBase` exists so the binding can be tested without a database.
 */
export function createKnowledgePrisma(createBase: () => PrismaClient = defaultCreateBase): KnowledgePrisma {
  return createTenantScopedClient(createBase() as any, { onMissingTenant: 'throw' }) as unknown as KnowledgePrisma;
}

let prisma: KnowledgePrisma | null = null;

export function getPrisma(): KnowledgePrisma {
  if (!prisma) {
    prisma = createKnowledgePrisma();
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
