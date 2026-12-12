import { PrismaClient } from '../../../node_modules/.prisma/document-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type DocumentPrisma = PrismaClient;

/** The production base client: one pool per process, URL from the environment. */
function defaultCreateBase(): PrismaClient {
  const base = new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({
          connectionLimit: 5,
          poolTimeout: 10,
          databaseUrl: process.env.DOCUMENT_DATABASE_URL,
        }),
      },
    },
    log: ['error', { emit: 'event', level: 'query' }],
  });
  attachSlowQueryLog(base as any, 'document-service');
  return base;
}

/**
 * Prisma client for document-service, tenant-bound.
 *
 * The tenant used to be a WHERE clause injected by `createTenantPrismaExtension`
 * from a service-local AsyncLocalStorage, which the database cannot see. The scoped
 * client opens a transaction, binds `app.current_tenant_id` in it and runs the
 * operation there, so the policy is what decides; with no tenant in scope it refuses
 * rather than running unscoped.
 *
 * `skipModels: ['DocumentVersion', 'DocumentPermission']` went with the extension.
 * Those two carry no tenantId of their own and are children of Document, so their
 * rows are governed by the derived policy in
 * prisma/migrations/20261212150000_child_tables_inherit_tenant - which this
 * conversion is what makes live, because it binds the setting the policy reads.
 *
 * `createBase` exists so the binding can be tested without a database.
 */
export function createDocumentPrisma(createBase: () => PrismaClient = defaultCreateBase): DocumentPrisma {
  return createTenantScopedClient(createBase() as any, { onMissingTenant: 'throw' }) as unknown as DocumentPrisma;
}

let prisma: DocumentPrisma | null = null;

export function getPrisma(): DocumentPrisma {
  if (!prisma) {
    prisma = createDocumentPrisma();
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
