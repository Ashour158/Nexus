/**
 * Tenant-scoped database access for services that run with RLS enforced.
 *
 * THE PROBLEM THIS SOLVES
 * Postgres RLS policies compare a row's `tenantId` to
 * `current_setting('app.current_tenant_id')`. Nothing in the services ever set
 * that setting, so a service connected as the non-owner application role
 * (`nexus_app`, which is what docker-compose.prod.yml and scripts/prod/deploy.sh
 * configure) sees zero rows and fails every write: the policies are correct and
 * match nothing. `withTenantSession()` in @nexus/security can bind a transaction
 * to a tenant, but it had no callers outside its own test.
 *
 * HOW IT IS FIXED HERE
 *   runInTenantScope(ctx, fn)          put the request's tenant in AsyncLocalStorage
 *   tenantScopeMiddleware              a Fastify preHandler that does that for every request
 *   createTenantScopedClient(prisma)   a client whose every query runs inside a
 *                                      transaction with the tenant bound
 *
 * Every statement therefore executes in a transaction that already ran
 * `set_config('app.current_tenant_id', <tenant>, true)`. It has to be
 * transaction-local: a session-level SET would be inherited by whichever request
 * next picks up that pooled connection.
 *
 * FAIL CLOSED
 * With no tenant in scope the scoped client throws instead of querying. A query
 * that silently returns nothing is a bug report; a query that silently returns
 * every tenant's rows is a breach. Background work that must span tenants calls
 * `withCrossTenantSession(prisma, reason, fn)` from @nexus/security, which sets
 * the documented escape hatch and leaves an audit trail in the call site.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export interface TenantScope {
  tenantId: string;
  userId?: string;
}

const storage = new AsyncLocalStorage<TenantScope>();

/** The tenant bound to the current async context, if any. */
export function currentTenantScope(): TenantScope | undefined {
  return storage.getStore();
}

/**
 * Run `fn` with `ctx` bound. Everything `fn` awaits, including the queries it
 * issues through a scoped client, runs inside the tenant's session.
 */
export function runInTenantScope<T>(ctx: TenantScope, fn: () => T): T {
  if (!ctx?.tenantId) throw new Error('runInTenantScope requires a tenantId');
  return storage.run({ ...ctx }, fn);
}

/**
 * Bind the current async context to the request's tenant.
 *
 * `enterWith` rather than `run` on purpose: a Fastify hook returns before the
 * handler runs, so the store has to persist into the rest of the request rather
 * than be scoped to the hook's callback.
 */
export function enterTenantScope(ctx: TenantScope): void {
  if (!ctx?.tenantId) throw new Error('enterTenantScope requires a tenantId');
  storage.enterWith({ ...ctx });
}

/** SQL that binds the transaction to a tenant. Values are escaped, not interpolated raw. */
export function buildTenantSessionSql(ctx: TenantScope): string[] {
  const escape = (value: string, name: string): string => {
    if (/[\0\n\r;\\\x1a]/.test(value)) throw new Error(`Invalid characters in RLS setting ${name}`);
    return value.replace(/'/g, "''");
  };
  const statements = [`SELECT set_config('app.current_tenant_id', '${escape(ctx.tenantId, 'app.current_tenant_id')}', true)`];
  if (ctx.userId) {
    statements.push(`SELECT set_config('app.current_user_id', '${escape(ctx.userId, 'app.current_user_id')}', true)`);
  }
  return statements;
}

const MODEL_OPERATIONS = new Set([
  'findMany', 'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow',
  'create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert',
  'delete', 'deleteMany', 'count', 'aggregate', 'groupBy', 'fields',
]);

/** Raw SQL entry points: wrapped as well, so raw queries cannot escape the session. */
const RAW_OPERATIONS = new Set(['$queryRaw', '$queryRawUnsafe', '$executeRaw', '$executeRawUnsafe']);

/** Everything else is passed straight through (`$transaction`, `$connect`, `$disconnect`, ...). */
export interface TenantScopedClientOptions {
  /**
   * What to do when a query runs with no tenant in scope.
   *   'throw'    (default) refuse the query
   *   'unscoped' run it on the raw client, for a deliberate transition period
   */
  onMissingTenant?: 'throw' | 'unscoped';
}

function isModelDelegate(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  for (const key of MODEL_OPERATIONS) {
    if (typeof (value as Record<string, unknown>)[key] === 'function') return true;
  }
  return false;
}

/**
 * Wrap a Prisma client so every model and raw query runs inside a transaction
 * bound to the current tenant scope.
 *
 * The wrapped client is API-compatible for reads and writes; `$transaction` is
 * passed through untouched, so code that manages its own transaction keeps
 * working — it must then set the tenant itself with `withTenantSession`.
 */
export function createTenantScopedClient<T extends object>(
  prisma: T,
  options: TenantScopedClientOptions = {}
): T {
  const onMissingTenant = options.onMissingTenant ?? 'throw';
  const raw = prisma as unknown as {
    $transaction: (fn: (tx: any) => Promise<unknown>) => Promise<unknown>;
  };

  /** Run one operation with the tenant bound, in its own transaction. */
  const scoped = async (label: string, run: (tx: any, ctx: TenantScope) => Promise<unknown>) => {
    const ctx = storage.getStore();
    if (!ctx?.tenantId) {
      if (onMissingTenant === 'unscoped') return run(prisma, { tenantId: '' });
      throw new Error(
        `${label} ran with no tenant in scope. RLS is enforced for this connection, so the query ` +
          `would match nothing. Bind a tenant with runInTenantScope() (request paths) or ` +
          `withCrossTenantSession() from @nexus/security (deliberate cross-tenant work).`
      );
    }
    return raw.$transaction(async (tx) => {
      for (const statement of buildTenantSessionSql(ctx)) {
        await tx.$executeRawUnsafe(statement);
      }
      return run(tx, ctx);
    });
  };

  const wrapDelegate = (modelName: string, delegate: Record<string, unknown>) =>
    new Proxy(delegate, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof prop === 'string' && typeof value === 'function' && MODEL_OPERATIONS.has(prop)) {
          return (...args: unknown[]) => scoped(`${modelName}.${prop}`, (tx) => tx[modelName][prop](...args));
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  return new Proxy(prisma as Record<string | symbol, unknown>, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop === 'string' && RAW_OPERATIONS.has(prop) && typeof value === 'function') {
        return (first: unknown, ...rest: unknown[]) =>
          scoped(prop, (tx) => tx[prop](first, ...rest));
      }
      if (isModelDelegate(value)) return wrapDelegate(prop as string, value as Record<string, unknown>);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as T;
}

/**
 * Fastify preHandler that binds each authenticated request to its tenant.
 *
 * Registered after the JWT preHandler, so `request.user` is populated. Requests
 * without a tenant (health checks, public routes) run with no scope: a scoped
 * client then refuses their queries, which is the intended behaviour — a public
 * route has no business reading tenant rows through it.
 */
export function tenantScopeMiddleware() {
  return async (request: { user?: { tenantId?: string; sub?: string } }): Promise<void> => {
    const user = request.user;
    if (user?.tenantId) enterTenantScope({ tenantId: user.tenantId, userId: user.sub });
  };
}
