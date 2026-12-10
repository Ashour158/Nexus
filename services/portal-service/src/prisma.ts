import { PrismaClient } from '../../../node_modules/.prisma/portal-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type PortalPrisma = PrismaClient;

let prisma: PortalPrisma | null = null;
let scoped: PortalPrisma | null = null;

/** The plain client. Use it for health checks and for the two-step token lookups. */
export function getPrisma(): PortalPrisma {
  if (!prisma) {
    prisma = new PrismaClient({
      datasources: {
        db: {
          url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.PORTAL_DATABASE_URL }),
        },
      },
      log: ['error'],
    });
  }
  return prisma;
}

/**
 * The tenant-scoped client every route uses.
 *
 * Each query runs inside a transaction that first sets `app.current_tenant_id`
 * from the request's tenant scope (bound by `tenantScopeMiddleware` for JWT
 * requests, and by `runInTenantScope` inside the public token flows). With no
 * tenant in scope it throws instead of querying: a query that silently returns
 * nothing is a bug report, a query that returns every tenant's rows is a breach.
 *
 * `$transaction` passes straight through to the underlying client, which is what
 * the token pins in lib/pinned-lookup.ts rely on — they need their own
 * transaction, not a tenant-bound one.
 */
export function getScopedPrisma(): PortalPrisma {
  if (!scoped) scoped = createTenantScopedClient(getPrisma());
  return scoped;
}
