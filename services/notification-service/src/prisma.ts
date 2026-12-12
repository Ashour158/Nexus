import { PrismaClient } from '../../../node_modules/.prisma/notification-client/index.js';
import { attachSlowQueryLog, buildDatabaseUrl } from '@nexus/service-utils/db';
import { createTenantScopedClient } from '@nexus/service-utils';

/** The production base client: one pool per process, URL from the environment. */
function defaultCreateBase(): PrismaClient {
  return new PrismaClient({
    datasources: {
      db: {
        url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.NOTIFICATION_DATABASE_URL }),
      },
    },
    log: [{ emit: 'event', level: 'query' }],
  });
}

/**
 * Notification service Prisma client, tenant-bound.
 *
 * The tenant used to be a WHERE clause injected by `createTenantPrismaExtension`,
 * which the database cannot see. This file's own history is why that mattered:
 * the extension throws when its AsyncLocalStorage is empty, the Kafka consumers
 * never seeded it, and the service produced ZERO notifications for a while while
 * looking perfectly healthy. A mechanism that fails silently when nobody sets it
 * up is not a mechanism.
 *
 * Now the client opens a transaction, binds `app.current_tenant_id` in it and
 * runs the operation there, so the policy decides; with no tenant in scope it
 * refuses. The scope is entered by `runInTenantScope` on the consumer path (see
 * `consumers/tenant-bound.ts`) and by `enterTenantScope` on the request path
 * (src/index.ts).
 *
 * `skipModels` was `new Set([])` and is gone with the extension. `createBase`
 * exists so the binding can be tested without a database; production passes
 * nothing.
 */
export function createNotificationPrisma(createBase: () => PrismaClient = defaultCreateBase): PrismaClient {
  const base = createBase();
  attachSlowQueryLog(base as any, 'notification-service');
  return createTenantScopedClient(base, { onMissingTenant: 'throw' }) as unknown as PrismaClient;
}

export type NotificationPrisma = PrismaClient;
