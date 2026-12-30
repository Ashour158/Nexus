import { PrismaClient, type Prisma } from '../../../node_modules/.prisma/billing-client/index.js';
import { createTenantScopedClient } from '@nexus/service-utils';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';

export type BillingPrisma = PrismaClient;
export type BillingTransaction = Prisma.TransactionClient;

/** The production base client: one pool per process, URL from the environment. */
function defaultCreateBase(): PrismaClient {
  const base = new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({
          connectionLimit: 5,
          poolTimeout: 10,
          databaseUrl: process.env.BILLING_DATABASE_URL,
        }),
      },
    },
    log:
      process.env.NODE_ENV === 'development'
        ? ['warn', 'error', { emit: 'event', level: 'query' }]
        : ['error', { emit: 'event', level: 'query' }],
  });
  attachSlowQueryLog(base as any, 'billing-service');
  return base;
}

/**
 * Prisma client for billing-service, tenant-bound.
 *
 * The tenant used to be a WHERE clause injected by `createTenantPrismaExtension`
 * from `alsStore`, which the database cannot see. The scoped client opens a
 * transaction, binds `app.current_tenant_id` in it and runs the operation there, so
 * the policy is what decides; with no tenant in scope it refuses rather than running
 * unscoped.
 *
 * The public Stripe webhook is the one path that legitimately has no tenant: it reads
 * through a pin (lib/pinned-lookup.ts) on the raw client, and every write that follows
 * runs inside the tenant the pin discovered.
 *
 * `createBase` exists so the binding can be tested without a database.
 */
export function createBillingPrisma(createBase: () => PrismaClient = defaultCreateBase): BillingPrisma {
  return createTenantScopedClient(createBase() as any, { onMissingTenant: 'throw' }) as unknown as BillingPrisma;
}

/**
 * The raw client a pin runs on.
 *
 * A pin transaction binds the identifier the public route carries, not a tenant, so the
 * scoped client refuses it by design. The pin policy is what limits that read to the one
 * row the identifier names, and it is read-only (`WITH CHECK (false)`), so nothing is
 * written outside a tenant scope.
 */
export function createBillingRawClient(createBase: () => PrismaClient = defaultCreateBase): PrismaClient {
  return createBase();
}
