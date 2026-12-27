/**
 * Tenant-scoped database access for services that run with RLS enforced.
 *
 * THE PROBLEM THIS SOLVES
 * Postgres RLS policies compare a row's `tenantId` to
 * `current_setting('app.current_tenant_id')`. Nothing in the services ever set
 * that setting, so a service connected as the non-owner application role
 * (`nexus_app`, which is what docker-compose.prod.yml and scripts/prod/deploy.sh
 * configure) sees zero rows and fails every write: the policies are correct and
 * match nothing. (@nexus/security used to carry a second implementation of this,
 * `withTenantSession`, whose only caller was its own unit test; it was deleted
 * rather than left beside this one, because two implementations of a binding and
 * one green test is how a service ends up binding the one nothing reads.)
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
 * every tenant's rows is a breach. Background work that must span tenants needs a
 * mechanism the database itself honours: a permissive policy bound to a dedicated
 * role (the outbox relay's `nexus_relay`), or a SECURITY DEFINER function for the
 * one read that has to span tenants. There is no flag: `app.cross_tenant` and the
 * `nexus_cross_tenant()` policies that read it were removed, because a setting
 * any application connection can set protects nothing.
 *
 * WHAT THIS GUARD DOES NOT COVER, largest first
 *   1. THE $transaction PATH, and it is bigger than the two gaps below together.
 *      runTransaction hands the callback the real transaction client on purpose,
 *      so `tx.<model>.write(...)` inside it never passes through this proxy. Counted
 *      in this repository: 68 caller-managed transactions issuing 170 writes
 *      through `tx.<model>` across 16 services - finance 8, crm 6, auth 3, ticket 3.
 *      Those writes are protected by the RLS binding and the policy, which is real
 *      at the `policies` posture and nothing at `role-only`. So the guard's coverage
 *      is every write issued through the client's own delegates, NOT every write.
 *   2. Deletes by id: a `delete` carries no payload to compare, so a foreign id
 *      reaches the database and the policy is what refuses it.
 *   3. Nested relation writes: see tenantIdsNamedIn above.
 *
 * The function is still CREATED by infrastructure/postgres/migrations/20261210120000
 * and by ticket-service's 20261211090000, and DROPPED again by 20261211180000 and
 * ticket-service's 20261211181000 in the same deploy. A migration that defines
 * nexus_cross_tenant() is history, not state: do not restore it on the strength of
 * finding it there.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { runInAmbientTransaction } from '@nexus/shared-types';
import { TenantMismatchError } from './errors.js';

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

/**
 * The row level security setting names, defined once, here.
 *
 * Every policy in every policied database reads one of these and every binding in
 * the services writes one. A call site that spells a setting name out by hand is a
 * bug: it stops being greppable next to the policies that read it, and the two
 * spellings drift until a path binds one thing and is policied by another. Import
 * from here; do not retype a name.
 *
 * WHICH ONE TO REACH FOR
 *   tenant        the request's tenant. The request scope sets it for authenticated
 *                 requests. A public path binds it by hand only once it has
 *                 resolved the tenant from something the caller presented (a reset
 *                 row, an invitation row, a slug) or from the id it is about to
 *                 write.
 *   user          the request's verified user id. The request scope sets it from
 *                 the JWT. Never bound by hand: there is no path where a caller
 *                 should be able to name a user this way.
 *   authUserId    a person named by a credential on a path with no session (an MFA
 *                 challenge token, a password-reset row). Bound explicitly with
 *                 withAuthUserId.
 *   authEmail     an address the caller typed, before any row is known.
 *   inviteToken / resetToken / sessionToken
 *                 the hash of a bearer credential the caller presented.
 *   workspaceSlug a workspace slug, for the one read that tells login which tenant
 *                 an email belongs to.
 */
export const RLS_SETTINGS = {
  tenant: 'app.current_tenant_id',
  user: 'app.current_user_id',
  authUserId: 'app.auth_user_id',
  authEmail: 'app.auth_email',
  inviteToken: 'app.invite_token',
  resetToken: 'app.reset_token',
  sessionToken: 'app.session_token',
  workspaceSlug: 'app.workspace_slug',
} as const;

/** SQL that binds the transaction to a tenant. Values are escaped, not interpolated raw. */
function tenantSettings(ctx: TenantScope): string[] {
  const escape = (value: string, name: string): string => {
    if (/[\0\n\r;\\\x1a]/.test(value)) throw new Error(`Invalid characters in RLS setting ${name}`);
    return value.replace(/'/g, "''");
  };
  const statements = [
    `set_config('${RLS_SETTINGS.tenant}', '${escape(ctx.tenantId, RLS_SETTINGS.tenant)}', true)`,
  ];
  if (ctx.userId) {
    statements.push(
      `set_config('${RLS_SETTINGS.user}', '${escape(ctx.userId, RLS_SETTINGS.user)}', true)`
    );
  }
  return statements;
}

// Preserve the public list and array-transaction result shape. Interactive
// transactions bind both independent, transaction-local settings in one trip.
export function buildTenantSessionSql(ctx: TenantScope): string[] {
  return tenantSettings(ctx).map(setting => 'SELECT ' + setting);
}

function bindTenantSessionSql(ctx: TenantScope): string {
  return 'SELECT ' + tenantSettings(ctx).join(', ');
}

const MODEL_OPERATIONS = new Set([
  'findMany', 'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow',
  'create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert',
  'delete', 'deleteMany', 'count', 'aggregate', 'groupBy', 'fields',
]);

/** Raw SQL entry points: wrapped as well, so raw queries cannot escape the session. */
const RAW_OPERATIONS = new Set(['$queryRaw', '$queryRawUnsafe', '$executeRaw', '$executeRawUnsafe']);

/**
 * `updateMany` refuses a foreign tenant in `data` and never inspects `where`, and
 * that asymmetry is deliberate: `data` is code's business, `where` is the policy's
 * business. At the `role-only` posture an `updateMany` with a foreign `where`
 * therefore still writes, because nothing in this process inspects it - the policy
 * is what refuses it at `policies`.
 *
 * Operations whose arguments carry the row being written. A tenant named in one
 * of these must be the bound tenant; see assertNoForeignTenant.
 */
const WRITE_OPERATIONS = new Set([
  'create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert',
]);

/**
 * Collect every `tenantId` a write payload names, one level deep.
 *
 * WHAT IS COVERED: `data` as an object (create/update/upsert) and as an array
 * (createMany, createManyAndReturn) - the scalar fields at the top of `data`.
 *
 * WHAT IS NOT: every relation write. Prisma nests a relation write at least two
 * levels below `data`, so `data: { contacts: { create: [{ tenantId }] } }` stops
 * at `depth > 1` before the nested tenantId is ever read. An earlier version of
 * this comment claimed one level covered "every shape the services use today" and
 * offered that exact shape as the covered case; it was wrong, and a comment that
 * overstates coverage is read by the next seat as a specification.
 */
function tenantIdsNamedIn(payload: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 1 || payload === null || typeof payload !== 'object') return out;
  if (Array.isArray(payload)) {
    for (const item of payload) tenantIdsNamedIn(item, out, depth + 1);
    return out;
  }
  const record = payload as Record<string, unknown>;
  const named = record.tenantId;
  if (typeof named === 'string' && named.length > 0) out.push(named);
  for (const [key, value] of Object.entries(record)) {
    if (key === 'tenantId') continue;
    if (value !== null && typeof value === 'object') tenantIdsNamedIn(value, out, depth + 1);
  }
  return out;
}

/**
 * Refuse a write whose payload names a tenant other than the bound one.
 *
 * The bound tenant is what the RLS session was set to; a payload naming anything
 * else is a caller trying to write into another tenant's data. Correct writes -
 * the payload naming the bound tenant, or naming none at all - are untouched.
 */
function assertNoForeignTenant(
  modelName: string,
  operation: string,
  args: unknown[],
  boundTenant: string
): void {
  const first = args[0];
  if (!first || typeof first !== 'object') return;
  const payload = first as Record<string, unknown>;
  const candidates: unknown[] = [payload.data];
  if (operation === 'upsert') candidates.push(payload.create, payload.update);
  for (const candidate of candidates) {
    for (const named of tenantIdsNamedIn(candidate)) {
      if (named !== boundTenant) {
        throw new TenantMismatchError(modelName, operation, named, boundTenant);
      }
    }
  }
}

declare const scopedClientBrand: unique symbol;

/**
 * A client whose every query runs inside a transaction bound to the current tenant.
 *
 * The brand is what makes it unassignable to {@link UnscopedClient}. A sink that must run
 * with no tenant bound — the health probe's `SELECT 1`, `nexus_active_tenants()` — takes
 * an `UnscopedClient`, so handing it the scoped client is a build error. At runtime the
 * same mistake is quiet: the probe answers 503 and a sweep's tick catches the throw,
 * warns, and finds nothing while the service reports healthy.
 */
export type TenantScopedClient<T> = T & { readonly [scopedClientBrand]: true };

/**
 * A client that is not tenant-scoped: one that can run with no tenant bound.
 *
 * An ordinary client satisfies this. A {@link TenantScopedClient} does not, which is the
 * whole point: the health probe, the cross-tenant id read and anything else that runs
 * outside a tenant scope must be given the raw client, and the compiler says so.
 */
export type UnscopedClient<T> = T & { readonly [scopedClientBrand]?: never };

/**
 * Every client this module has wrapped, so a sink that must run with no tenant bound can
 * refuse one at the moment it is called.
 *
 * The type brand below catches the mistake wherever the scoped type survives. A service
 * that casts its getter back to its own client type (`as unknown as PrismaClient`, which
 * most of them do) erases it, and that is the shape the mistake actually ships in: the
 * health probe then answers 503 and a sweep's tick warns and finds nothing. This set is
 * how those call sites fail with a message that names the cause instead.
 */
const scopedClients = new WeakSet<object>();

/** True when this exact client object was produced by {@link createTenantScopedClient}. */
export function isTenantScopedClient(client: unknown): boolean {
  return typeof client === 'object' && client !== null && scopedClients.has(client as object);
}

/** Everything else is passed straight through (`$connect`, `$disconnect`, `$extends`, ...). */
export interface TenantScopedClientOptions {
  /**
   * What to do when a query runs with no tenant in scope.
   *   'throw'    (default) refuse the query
   *   'unscoped' run it on the raw client, for a deliberate transition period
   */
  onMissingTenant?: 'throw' | 'unscoped';
  /**
   * How long a scoped operation may wait for a pooled connection before it
   * fails with P2028 ("Unable to start a transaction in the given time").
   *
   * Prisma's default is 2000 ms, and that default is a cliff: the raw client
   * queues on the pool for pool_timeout (10 s in these services), while a
   * scoped operation gives up after 2 s. Measured on a pool of 5 with a 202 ms
   * statement and 40 concurrent list requests: the raw client served 40/40, the
   * scoped client served 20/40 and returned 500 for the rest. Match this to the
   * connection pool's own timeout so the binding queues like the client it
   * replaces instead of failing earlier than it.
   */
  maxWaitMs?: number;
  /**
   * How long the transaction itself may run, in ms. Prisma's default is 5000.
   * A statement that legitimately takes longer than this inside a scoped
   * transaction fails, so keep it above the slowest expected statement.
   */
  timeoutMs?: number;
}

/** Default connection-acquire wait: the pool timeout these services configure. */
export const DEFAULT_TENANT_SCOPE_MAX_WAIT_MS = 10_000;
/** Default transaction budget: comfortably above a slow aggregate on a large table. */
export const DEFAULT_TENANT_SCOPE_TIMEOUT_MS = 15_000;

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
 * `$transaction` is wrapped too. Code that opens its own transaction — a ticket
 * create that needs a gapless per-tenant counter, for example — gets the tenant
 * bound as the first statement inside that transaction, so the statements the
 * caller runs through `tx` see `app.current_tenant_id`. Passing the user's
 * `$transaction` straight through leaves that transaction unscoped: with RLS
 * enforced, every write inside it fails with 42501 and every read comes back
 * empty. (Found by tests/ticket-service/.../tenant-isolation.test.ts.)
 */
export function createTenantScopedClient<T extends object>(
  prisma: UnscopedClient<T>,
  options: TenantScopedClientOptions = {}
): TenantScopedClient<T> {
  const onMissingTenant = options.onMissingTenant ?? 'throw';
  // Explicit, because Prisma's interactive-transaction default (maxWait 2000)
  // is shorter than the pool timeout the raw client honours, which turns pool
  // contention into 500s that the un-scoped client would have queued through.
  const txOptions = {
    maxWait: options.maxWaitMs ?? DEFAULT_TENANT_SCOPE_MAX_WAIT_MS,
    timeout: options.timeoutMs ?? DEFAULT_TENANT_SCOPE_TIMEOUT_MS,
  };
  const raw = prisma as unknown as {
    $transaction: (arg: unknown, ...rest: unknown[]) => Promise<unknown>;
    $executeRawUnsafe: (sql: string) => Promise<unknown>;
  };

  /** Run one operation with the tenant bound, in its own transaction. */
  const scoped = async (label: string, run: (tx: any, ctx: TenantScope) => Promise<unknown>) => {
    const ctx = storage.getStore();
    if (!ctx?.tenantId) {
      if (onMissingTenant === 'unscoped') return run(prisma, { tenantId: '' });
      throw new Error(
        `${label} ran with no tenant in scope. RLS is enforced for this connection, so the query ` +
          `would match nothing. Bind a tenant with runInTenantScope() (request paths). For ` +
          `work that must span tenants, use a role-bound policy or a SECURITY DEFINER function: ` +
          `there is no cross-tenant flag to set.`
      );
    }
    return raw.$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe(bindTenantSessionSql(ctx));
      // Publish the transaction to the ambient store so a writer that runs
      // inside this operation - the outbox row a mutation announces - writes
      // on THIS connection and commits with THIS commit, instead of taking a
      // second connection from the pool and committing on its own.
      // `await` inside the scope, not `return run(...)`: Prisma's delegate call
      // returns a thenable whose query is executed when it is awaited, and the
      // query hooks run at that point. Returning it directly lets the execution
      // happen after this callback's async context has ended, and the hook then
      // sees an empty store. Awaiting inside keeps the transaction visible to
      // every hook the operation runs.
      return runInAmbientTransaction(tx, async () => {
        const result = await run(tx, ctx);
        return result;
      });
    }, txOptions);
  };

  const wrapDelegate = (modelName: string, delegate: Record<string, unknown>) =>
    new Proxy(delegate, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof prop === 'string' && typeof value === 'function' && MODEL_OPERATIONS.has(prop)) {
          return (...args: unknown[]) => {
            // A write that names a tenant other than the bound one is refused
            // before the transaction opens. Binding the session variable does
            // not stop it: the policy refuses such a row only on a database that
            // has policies, so on a role-only database the row landed in
            // whichever tenant the caller typed. See TenantMismatchError.
            const ctx = storage.getStore();
            if (ctx?.tenantId && WRITE_OPERATIONS.has(prop)) {
              assertNoForeignTenant(modelName, prop, args, ctx.tenantId);
            }
            return scoped(`${modelName}.${prop}`, (tx) => tx[modelName][prop](...args));
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  /**
   * Run a caller-managed transaction with the tenant bound inside it. The
   * callback form gets the real transaction client, so every statement the
   * caller makes through `tx` runs in the bound transaction; the array form
   * gets the session statements prepended, which run before the batch.
   */
  const runTransaction = async (arg: unknown, ...rest: unknown[]) => {
    const ctx = storage.getStore();
    if (!ctx?.tenantId) {
      if (onMissingTenant === 'unscoped') return raw.$transaction(arg as never, ...(rest as never[]));
      throw new Error(
        '$transaction ran with no tenant in scope. RLS is enforced for this connection, so ' +
          'every statement in the transaction would fail. Bind a tenant with runInTenantScope() ' +
          '(request paths). For work that must span tenants, use a role-bound policy or a ' +
          'SECURITY DEFINER function: there is no cross-tenant flag to set.'
      );
    }

    if (typeof arg === 'function') {
      const callerOptions = (rest[0] ?? {}) as Record<string, unknown>;
      return raw.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(bindTenantSessionSql(ctx));
        return runInAmbientTransaction(tx, () => (arg as (tx: any) => Promise<unknown>)(tx));
      }, { ...txOptions, ...callerOptions } as never);
    }
    if (Array.isArray(arg)) {
      const sessionOps = buildTenantSessionSql(ctx).map((statement) => raw.$executeRawUnsafe(statement));
      return raw.$transaction([...sessionOps, ...arg] as never, ...(rest as never[]));
    }
    return raw.$transaction(arg as never, ...(rest as never[]));
  };

  const scopedClient = new Proxy(prisma as Record<string | symbol, unknown>, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      // The raw client behind the scoped one. Only for work that has no tenant
      // to bind yet (see withPinnedSetting); everything else should go through
      // the scoped client so the tenant is bound for it.
      if (prop === RAW_CLIENT) return prisma;
      if (prop === '$transaction' && typeof value === 'function') {
        return (arg: unknown, ...rest: unknown[]) => runTransaction(arg, ...rest);
      }
      if (typeof prop === 'string' && RAW_OPERATIONS.has(prop) && typeof value === 'function') {
        return (first: unknown, ...rest: unknown[]) =>
          scoped(prop, (tx) => tx[prop](first, ...rest));
      }
      if (isModelDelegate(value)) return wrapDelegate(prop as string, value as Record<string, unknown>);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  scopedClients.add(scopedClient);
  return scopedClient as unknown as TenantScopedClient<T>;
}

/**
 * The raw client behind a tenant-scoped one.
 *
 * A public surface — a CSAT link, a deal-room link, a portal token — has no
 * tenant to bind until it has read the row its pin admits. The scoped client
 * refuses to open a transaction with no tenant in scope, which is correct for
 * every ordinary query and fatal for a pinned lookup, so a pin has to be set on
 * the raw client. This symbol is how a helper recovers that client from either
 * one, so a caller cannot get it wrong by passing the scoped client.
 */
export const RAW_CLIENT = Symbol.for('nexus.rawPrismaClient');

/** The raw client behind a scoped one; the client itself when it is already raw. */
export function rawClientOf<T extends object>(client: T): UnscopedClient<T> {
  const raw = (client as unknown as Record<symbol, unknown>)[RAW_CLIENT];
  return ((raw as T | undefined) ?? client) as UnscopedClient<T>;
}

/**
 * Bind a transaction-local pin and run `fn` inside that transaction, with no
 * tenant in scope.
 *
 * WHY THIS EXISTS: every service that serves one unauthenticated link had its
 * own copy of this, and each copy opened the transaction on the client it was
 * handed. Handed the tenant-scoped client — which is what the request path
 * holds — the guard refuses before the pin is set, so the link fails for every
 * anonymous visitor. That is a wiring mistake with no visible symptom at the
 * policy level, which is why it is a shared helper now and not a convention.
 *
 * The pin is transaction-local, so it cannot outlive the transaction or leak
 * across a pooled connection; do not move it to session scope.
 */
export async function withPinnedSetting<T>(
  client: object,
  setting: string,
  value: string,
  fn: (tx: any) => Promise<T>
): Promise<T> {
  const raw = rawClientOf(client) as unknown as {
    $transaction: (arg: (tx: any) => Promise<T>, opts?: unknown) => Promise<T>;
  };
  return raw.$transaction(
    async (tx: any) => {
      await tx.$executeRawUnsafe('SELECT set_config($1, $2, true)', setting, value);
      return fn(tx);
    },
    {
      maxWait: DEFAULT_TENANT_SCOPE_MAX_WAIT_MS,
      timeout: DEFAULT_TENANT_SCOPE_TIMEOUT_MS,
    }
  );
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

/**
 * The request hook the tenant-bound services install.
 *
 * Same as `tenantScopeMiddleware`, plus the internal-route source: `createService` steps the JWT
 * preHandler aside for a request carrying a matching `x-service-token` and seeds
 * `requestContext` from the caller's `x-tenant-id` instead, so an internal route has a tenant and
 * no `request.user`. Reading both here is what keeps one hook correct for both kinds of request;
 * a hook that reads only `request.user` binds nothing on an internal route, and under the policies
 * that route then reads zero rows.
 *
 * Kept separate from `tenantScopeMiddleware` rather than folded into it, so services already using
 * that one keep the behaviour they were reviewed with.
 */
export function requestTenantScopeHook() {
  // `any` on the parameter, because Fastify's preHandler type is what this is passed to and it
  // carries the whole request (user, requestContext, raw, log). The two fields read are named here
  // rather than in the signature.
  return async function requestTenantScope(request: any): Promise<void> {
    const user = request?.user as { tenantId?: string; sub?: string } | undefined;
    const fromContext = request?.requestContext?.get?.('tenantId');
    const tenantId = user?.tenantId ?? (typeof fromContext === 'string' ? fromContext : undefined);
    if (tenantId) enterTenantScope({ tenantId, userId: user?.sub });
  };
}
