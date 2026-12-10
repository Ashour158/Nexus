import { getTenantId as getSharedTenantId } from '@nexus/service-utils/request-context';
import { PrismaClient } from '../../../node_modules/.prisma/comm-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';
import { createTenantPrismaExtension } from '@nexus/service-utils/prisma-tenant';
import { AsyncLocalStorage } from 'node:async_hooks';

export const tenantAls = new AsyncLocalStorage<{ tenantId: string }>();

export type CommPrisma = ReturnType<typeof createCommPrisma>;

let base: PrismaClient | null = null;
let scoped: CommPrisma | null = null;

/** The plain (unextended) client. Created once and shared by both accessors below. */
function getBasePrisma(): PrismaClient {
  if (!base) {
    base = new PrismaClient({
      datasources: {
        db: {
          url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.COMM_DATABASE_URL }),
        },
      },
    });
  }
  return base;
}

/**
 * The client the authenticated routes use: the plain client plus the app-level
 * tenant extension, which stamps/filters `tenantId` from AsyncLocalStorage.
 *
 * That extension is defence in depth, not the boundary. The boundary is Postgres:
 * see getScopedPrisma below.
 */
export function createCommPrisma() {
  const client = getBasePrisma();
  return client.$extends(
    createTenantPrismaExtension(client as any, {
      getTenantId: () => tenantAls.getStore()?.tenantId ?? getSharedTenantId(),
      skipModels: new Set(['SequenceStep']),
    })
  );
}

/**
 * The tenant-scoped client the public routes use.
 *
 * Built on the UNEXTENDED client on purpose. The extension reads the request-context
 * ALS, which a webhook does not have, so it would either throw or stamp nothing;
 * the scoped client instead sets `app.current_tenant_id` inside each transaction,
 * which is what the policies actually compare against. With no tenant in scope it
 * throws rather than querying, so a public route that forgot to bind a tenant fails
 * loudly instead of silently updating zero rows.
 *
 * `$transaction` passes straight through, which the pins in
 * lib/pinned-lookup.ts rely on.
 */
export function getScopedPrisma(): CommPrisma {
  if (!scoped) scoped = createTenantScopedClient(getBasePrisma()) as unknown as CommPrisma;
  return scoped;
}
