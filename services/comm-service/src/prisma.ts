import { PrismaClient } from '../../../node_modules/.prisma/comm-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type CommPrisma = PrismaClient;

let base: PrismaClient | null = null;
let scoped: CommPrisma | null = null;

/** The plain (unextended) client. Created once and shared by every accessor below. */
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
 * The one client comm-service uses: tenant-bound.
 *
 * Until this change there were two, and which one a call site got decided
 * whether isolation applied. `createCommPrisma` returned the client with the
 * app-level Prisma extension, which filters in the WHERE clause and is invisible
 * to the database; `getScopedPrisma` returned the tenant-scoped client, which
 * binds `app.current_tenant_id` in the transaction that does the work. The
 * authenticated routes took the first and the public routes took the second, and
 * nothing recorded the choice.
 *
 * Now both names return the scoped client, so the binding is the client rather
 * than a property of the call site. It is built on the UNEXTENDED client on
 * purpose: the extension read a request-context AsyncLocalStorage that a webhook
 * and a consumer do not have, so it would either throw or stamp nothing, while
 * the scoped client sets the setting the policies actually compare against.
 *
 * With no tenant in scope the scoped client refuses rather than querying, which
 * is why the two public webhooks read their row through lib/pinned-lookup.ts on
 * the raw client first and bind the tenant that row names afterwards. That
 * pattern is unchanged by this commit and must stay: a plain swap here breaks
 * the public webhooks, because a pin transaction has no tenant to bind.
 *
 * `createBase` exists so the binding can be tested without a database; nothing in
 * production passes it.
 */
export function createCommPrisma(createBase: () => PrismaClient = getBasePrisma): CommPrisma {
  if (createBase !== getBasePrisma) {
    return createTenantScopedClient(createBase() as unknown as CommPrisma, { onMissingTenant: 'throw' });
  }
  return getScopedPrisma();
}

/** The tenant-scoped client. Kept as its own name because the routes import it. */
export function getScopedPrisma(): CommPrisma {
  if (!scoped) {
    scoped = createTenantScopedClient(getBasePrisma() as unknown as CommPrisma, {
      onMissingTenant: 'throw',
    });
  }
  return scoped;
}
