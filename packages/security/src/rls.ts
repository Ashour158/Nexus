/**
 * PostgreSQL Row-Level Security (RLS) session plumbing.
 *
 * READ THIS BEFORE USING IT
 * The database is the only place tenant isolation cannot be bypassed by a buggy
 * query, so the policies live in SQL
 * (`infrastructure/postgres/migrations/*_tenant_isolation_rls.sql`) and are
 * enforced by Postgres. Application code has exactly one job: tell Postgres
 * which tenant the current transaction belongs to, through the
 * `app.current_tenant_id` session setting.
 *
 * WHY A TRANSACTION AND NOT `SET`
 * The connection pool (Prisma → PgBouncer in transaction pooling mode) hands a
 * query to whichever backend is free, so a bare `SET` applies to a connection
 * that may not run the next statement. `set_config(name, value, true)` is
 * `SET LOCAL`: it is scoped to the transaction, and a transaction always runs on
 * one backend. That is why the helper below opens a transaction and why the
 * policies FAIL CLOSED when the setting is absent (an unscoped transaction sees
 * zero rows instead of every tenant's rows).
 *
 * WHAT WAS WRONG BEFORE
 * This module used to export `withRls(prisma)`, a Prisma `$use` middleware that
 * appended `tenantId` to query filters. Nothing in the repo ever called it, and
 * `buildRlsSessionSql()` emitted `SET LOCAL app.current_tenant_id` while the SQL
 * migration's `current_tenant_id()` read `app.current_tenant` — two different
 * settings, so the policies could never have matched even if both had been
 * wired. It looked like enforcement and enforced nothing. It is gone: a
 * middleware that silently does nothing when no context is set is worse than no
 * middleware, because it stops anyone from looking.
 *
 * Tenant scoping of ordinary Prisma calls is handled separately and already
 * fail-closed by `createTenantPrismaExtension` (packages/service-utils), which
 * refuses to run a tenant-scoped query with no tenant in context.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/** Session setting the RLS policies read. Must match the SQL migration. */
export const TENANT_GUC = 'app.current_tenant_id';

/** Set to 'on' by explicitly-declared cross-tenant work (sweeps, relayers). */
export const CROSS_TENANT_GUC = 'app.cross_tenant';

export interface RlsContext {
  tenantId: string;
  userId?: string;
  roles?: string[];
}

const rlsStorage = new AsyncLocalStorage<RlsContext>();

export function getRlsContext(): RlsContext | undefined {
  return rlsStorage.getStore();
}

/** @deprecated Use runWithRls, which scopes the context to a callback. */
export function setRlsContext(ctx: RlsContext): void {
  rlsStorage.enterWith(ctx);
}

/** @deprecated Use runWithRls. */
export function clearRlsContext(): void {
  rlsStorage.enterWith(undefined as unknown as RlsContext);
}

/** Execute a function within an RLS-bound async context. */
export function runWithRls<T>(ctx: RlsContext, fn: () => Promise<T>): Promise<T> {
  return rlsStorage.run(ctx, fn);
}

/**
 * Validate a value that is about to be embedded in a SQL literal.
 *
 * `set_config()` takes its value as a text argument, and `SET LOCAL` cannot be
 * parameterised, so the value has to be a literal. These characters can end the
 * literal or smuggle a second statement; a tenant id is a cuid, so rejecting
 * them outright is both safe and honest (a rejection here is a bug upstream, not
 * a user error).
 */
function assertSafeSettingValue(value: string, name: string): string {
  if (/[\0\n\r;\\\x1a]/.test(value)) {
    throw new Error(`Invalid characters in RLS setting ${name}`);
  }
  return value.replace(/'/g, "''");
}

/**
 * SQL that binds the transaction to a tenant. Each statement must be executed
 * inside the SAME transaction as the queries it protects.
 */
export function buildRlsSessionSql(ctx: RlsContext): string[] {
  const tenantId = assertSafeSettingValue(ctx.tenantId, TENANT_GUC);
  const statements = [`SELECT set_config('${TENANT_GUC}', '${tenantId}', true)`];
  if (ctx.userId) {
    const userId = assertSafeSettingValue(ctx.userId, 'app.current_user_id');
    statements.push(`SELECT set_config('app.current_user_id', '${userId}', true)`);
  }
  return statements;
}

/** SQL that marks a transaction as deliberately cross-tenant (policies allow all rows). */
export function buildCrossTenantSessionSql(): string[] {
  return [`SELECT set_config('${CROSS_TENANT_GUC}', 'on', true)`];
}

interface TransactionalPrisma {
  $transaction<T>(fn: (tx: TransactionalClient) => Promise<T>): Promise<T>;
}

interface TransactionalClient {
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<unknown>;
}

/**
 * Run `fn` inside a transaction bound to `ctx.tenantId`, so every statement it
 * issues is subject to the Postgres RLS policies.
 *
 * Use this for any code path that must be isolated even if a query forgets its
 * `where: { tenantId }` — background jobs, raw SQL, admin tooling, and the
 * request paths of a service that has RLS enforced.
 *
 *   await withTenantSession(prisma, { tenantId }, async (tx) => {
 *     return tx.deal.findMany();          // only this tenant's rows, by policy
 *   });
 */
export async function withTenantSession<T>(
  prisma: TransactionalPrisma,
  ctx: RlsContext,
  fn: (tx: TransactionalClient) => Promise<T>
): Promise<T> {
  const statements = buildRlsSessionSql(ctx);
  return prisma.$transaction(async (tx) => {
    for (const statement of statements) {
      await tx.$executeRawUnsafe(statement);
    }
    return fn(tx);
  });
}

/**
 * Run `fn` in a transaction where the RLS policies are explicitly suspended.
 * Only for work that must span tenants (relayers, sweeps, retention jobs); the
 * reason is required so `grep` finds every use.
 */
export async function withCrossTenantSession<T>(
  prisma: TransactionalPrisma,
  reason: string,
  fn: (tx: TransactionalClient) => Promise<T>
): Promise<T> {
  if (!reason || reason.trim().length === 0) {
    throw new Error('withCrossTenantSession requires a non-empty reason (it is an audit record)');
  }
  return prisma.$transaction(async (tx) => {
    for (const statement of buildCrossTenantSessionSql()) {
      await tx.$executeRawUnsafe(statement);
    }
    return fn(tx);
  });
}
