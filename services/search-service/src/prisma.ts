import { PrismaClient } from '../../../node_modules/.prisma/search-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { createTenantScopedClient } from '@nexus/service-utils';

/**
 * Prisma client for search-service, backing saved searches (SRCH-08) and
 * recent-search history (SRCH-09).
 *
 * These are per-user UX records, and the call sites do scope them by
 * `tenantId` + `userId` by hand. That was the whole boundary until now: a query
 * that forgot one of the two, or that ran through a path nobody re-read, read
 * another tenant's rows and looked fine. The client is tenant-bound, so a query
 * with no tenant in scope refuses instead of running unscoped, and the hand-written
 * predicates stay where they are as the row filter the policies agree with.
 *
 * `$read` is deliberately not carried over. The replica client is a plain property
 * on the base object, so the extension does not reach it, and exposing it would
 * put an unscoped client on a scoped one. Nothing in this service reads through
 * it today; a caller that needs it should wrap it the same way.
 *
 * Requires SEARCH_DATABASE_URL to point at a Postgres database (a new
 * `nexus_search` DB may need creating + `prisma migrate` run against it).
 */
export function createSearchPrisma() {
  const base = createPrismaClientWithReplicas(
    (url: string) => new PrismaClient({ datasources: { db: { url } } }),
    { connectionLimit: 3, poolTimeout: 10, writeUrl: process.env.SEARCH_DATABASE_URL }
  );
  return createTenantScopedClient(base, { onMissingTenant: 'throw' });
}

export type SearchPrisma = ReturnType<typeof createSearchPrisma>;
