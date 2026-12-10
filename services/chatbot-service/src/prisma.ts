import { PrismaClient } from '../../../node_modules/.prisma/chatbot-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

export type ChatbotPrisma = PrismaClient;

let prisma: ChatbotPrisma | null = null;
let scoped: ChatbotPrisma | null = null;

/** The plain client. Health checks, and the pin lookups that need their own transaction. */
export function getPrisma(): ChatbotPrisma {
  if (!prisma) {
    prisma = new PrismaClient({
      datasources: {
        db: {
          url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.CHATBOT_DATABASE_URL }),
        },
      },
      log: ['error'],
    });
  }
  return prisma;
}

/**
 * The tenant-scoped client the public routes use.
 *
 * Each query runs inside a transaction that first sets `app.current_tenant_id`
 * from the current tenant scope, bound by `tenantScopeMiddleware` for JWT requests
 * and by `runInTenantScope` inside the webhook and widget routes. With no tenant in
 * scope it throws rather than querying: the webhooks and the widget are public, so
 * "no tenant" there is a bug at the call site, not a reason to return nothing.
 *
 * `$transaction` passes straight through, which is what the session-token pin in
 * lib/pinned-lookup.ts relies on.
 */
export function getScopedPrisma(): ChatbotPrisma {
  if (!scoped) scoped = createTenantScopedClient(getPrisma());
  return scoped;
}
