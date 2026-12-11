import { PrismaClient } from '../../../node_modules/.prisma/finance-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { createTenantScopedClient } from '@nexus/service-utils';

/**
 * The tenant binding for finance-service.
 *
 * Every finance model carries `tenantId` directly, so every query runs inside a
 * transaction that has already set `app.current_tenant_id`, which is the setting
 * the policies read. A query with no tenant in scope refuses rather than running
 * unscoped, which matters most here: this service holds quotes, invoices and
 * payments, and the failure it replaces was a query that matched nothing and
 * looked exactly like an empty table.
 *
 * The `$extends`-based extension this replaces injected a `where` clause and could
 * be walked past by a raw query or a caller-managed transaction. The binding is at
 * the session, so those paths are covered too.
 *
 * `$read` is deliberately not carried over: it is a plain property on the base
 * object, the binding does not reach it, and exposing it would put an unscoped
 * client on a scoped one. Nothing in this service reads through it today.
 */
export function createFinancePrisma() {
  const base = createPrismaClientWithReplicas(
    (url: string) =>
      new PrismaClient({
        datasources: {
          db: { url },
        },
      }),
    { connectionLimit: 5, poolTimeout: 10 }
  );

  return createTenantScopedClient(base, { onMissingTenant: 'throw' });
}

export type FinancePrisma = ReturnType<typeof createFinancePrisma>;
