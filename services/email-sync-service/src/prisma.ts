import { PrismaClient } from '../../../node_modules/.prisma/email-sync-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type EmailSyncPrisma = PrismaClient;

let base: EmailSyncPrisma | null = null;
let scoped: EmailSyncPrisma | null = null;

/** The unextended client. The sweeps' candidate reads run on the sweeper client
 *  (lib/tenant-sweep.ts), never on this one. */
export function getBasePrisma(): EmailSyncPrisma {
  if (!base) {
    base = new PrismaClient({
      datasources: {
        db: {
          url: buildDatabaseUrl({
            connectionLimit: 5,
            poolTimeout: 10,
            databaseUrl: process.env.EMAIL_SYNC_DATABASE_URL,
          }),
        },
      },
    });
  }
  return base;
}

/**
 * The request-path client: every query runs inside a transaction that binds
 * `app.current_tenant_id`, so the policies have something to match. This service
 * persists OAuth refresh tokens at rest, so an unscoped read here is a credential
 * disclosure, not a display bug.
 */
export function getPrisma(): EmailSyncPrisma {
  if (!scoped) {
    scoped = createTenantScopedClient(getBasePrisma() as any, {
      onMissingTenant: 'throw',
    }) as unknown as EmailSyncPrisma;
  }
  return scoped;
}
