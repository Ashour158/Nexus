import { AsyncLocalStorage } from 'node:async_hooks';
import { isTenantScopedClient, type UnscopedClient } from './tenant-scope.js';

/**
 * Structural stand-in for a generated Prisma client.
 *
 * NOT `import type { PrismaClient } from '@prisma/client'`: every service here
 * generates its client to its own output path (`node_modules/.prisma/
 * <service>-client`), so the bare `@prisma/client` package has no generated
 * `default.d.ts` and exports no `PrismaClient`. That import failed this
 * package's typecheck AND build, and since every service depends on
 * @nexus/service-utils it failed the whole root build with it.
 *
 * This extension only ever reaches delegates dynamically
 * (`base[delegateName(model)]`, via an explicit cast), so it needs no structural
 * guarantees at all — `object` is the honest constraint.
 *
 * NOTE: do NOT tighten this to `Record<string, unknown>`. A generated
 * PrismaClient is a class instance with no index signature, so that constraint
 * rejects every real client (`Index signature for type 'string' is missing`).
 */
type PrismaClientLike = object;

/**
 * Thrown when a tenant-scoped Prisma model operation runs without a tenantId in
 * the request/consumer AsyncLocalStorage. This is a FAIL-CLOSED signal: rather
 * than silently running an unscoped (cross-tenant) query, the extension aborts.
 *
 * Seeing this in logs means a real bug at the call site — the code path did not
 * seed tenant context. Fix it by seeding the tenant ALS before the query
 * (HTTP preHandler already does this; Kafka consumers and internal
 * service-token routes must do it explicitly), OR — if the model is genuinely
 * tenant-less (global config, infra, cross-tenant lookup) — add it to the
 * `skipModels` allowlist passed to `createTenantPrismaExtension`.
 */
export class TenantContextError extends Error {
  readonly code = 'TENANT_CONTEXT_MISSING';
  constructor(
    public readonly model: string,
    public readonly operation: string
  ) {
    super(
      `Tenant context required for ${model}.${operation} but none was found in ` +
        `AsyncLocalStorage. Seed the tenant context before this query, or add ` +
        `"${model}" to skipModels if it is genuinely tenant-less.`
    );
    this.name = 'TenantContextError';
  }
}

/**
 * Marks a call stack as DELIBERATELY cross-tenant. See {@link runCrossTenant}.
 *
 * Separate from the tenant ALS on purpose: a cross-tenant sweep has no tenant,
 * and forcing one would mean inventing a fake tenantId — which is exactly the
 * kind of lie that hides bugs.
 */
const crossTenantAls = new AsyncLocalStorage<{ reason: string }>();

/**
 * Run `fn` with tenant scoping intentionally disabled.
 *
 * WHY THIS EXISTS
 * Some background work is legitimately cross-tenant: the rotten-deal sweep, SLA
 * scanners, the outbox relay, subscription pollers. They must see every tenant's
 * rows by design. Before this, such code "worked" only because tenant
 * enforcement was globally OFF (18 services default
 * `NEXUS_TENANT_ENFORCEMENT=off`), which meant a genuine missing-context BUG and
 * a legitimate cross-tenant SWEEP were indistinguishable — both silently ran
 * unscoped.
 *
 * The alternative design — forcing every poller to iterate tenant-by-tenant —
 * was rejected: it changes query patterns and performance across ~10 services,
 * and it does not actually make anything safer. A sweep that declares itself is
 * safe; the danger is *implicit* unscoped access.
 *
 * So: unscoped access is now impossible EXCEPT inside this wrapper, which
 * requires a written reason and is greppable. Auditing cross-tenant access is
 * `grep -r runCrossTenant`, and every hit carries its justification.
 *
 * WHAT THIS WRAPPER IS NOT, since the database-side escape hatch was removed: it
 * sets no setting any policy reads, so it does not widen what a connection can
 * see. On a database with the tenant policies enforced, a sweep inside it still
 * matches only the rows the tenant setting admits - which, with no tenant bound,
 * is none. That is why each of the twelve sweeps that calls this needs a
 * database-level mechanism of its own (a role-bound policy or a SECURITY DEFINER
 * function) before its database is enforced, and why none of them can be forced
 * today. This wrapper is the audit trail, not the mechanism.
 *
 * Use it ONLY for work that must span tenants. If you are reaching for it to
 * silence a TenantContextError on a request path, that is the bug — seed the
 * tenant context instead.
 *
 * @param reason short justification, e.g. 'rotten-deal sweep runs across all tenants'
 */
export function runCrossTenant<T>(reason: string, fn: () => Promise<T>): Promise<T> {
  if (!reason || reason.trim().length === 0) {
    throw new Error('runCrossTenant requires a non-empty reason (it is an audit record)');
  }
  return crossTenantAls.run({ reason }, fn);
}

/**
 * The tenant ids present in one table, for a sweep that has to walk tenants instead
 * of spanning them.
 *
 * Reads `nexus_active_tenants(source_table)` - a SECURITY DEFINER function that
 * returns tenant ids and nothing else (infrastructure/postgres/migrations/
 * 20261210110000_tenant_functions.sql). A sweep cannot discover tenants any other
 * way: outside a bound request `nexus_current_tenant()` is NULL, every
 * `tenant_isolation` policy matches nothing, and a scan returns zero rows without
 * raising, so the sweep reports success having examined nothing.
 *
 * The source table must be the table the sweep is about to scan: a tenant with no
 * rows there needs no pass, and a fixed source would miss tenants or make every
 * service depend on a table it does not own.
 */
/**
 * The tenant ids that have rows in `sourceTable`, read through `nexus_active_tenants()`.
 *
 * The one deliberate cross-tenant read a sweep makes. It runs with no tenant bound, so it
 * must be given the raw client: the scoped client refuses it, and inside a sweep's tick
 * that refusal is caught and only warned about, leaving the sweep finding nothing.
 */
export async function activeTenants(
  rawClient: UnscopedClient<object>,
  sourceTable: string
): Promise<string[]> {
  if (isTenantScopedClient(rawClient)) {
    throw new Error(
      `nexus_active_tenants('${sourceTable}') was given the tenant-scoped client. It runs with no ` +
        'tenant bound, so the scoped client refuses it and the sweep would find nothing and report ' +
        'healthy. Pass the raw client (getRawPrisma(), or rawClientOf() on the scoped one).'
    );
  }
  // Called as a member, never through a detached reference: Prisma's $queryRaw is a
  // method that reads `this._createPrismaPromise`, so `const q = client.$queryRaw; q\`...\``
  // throws "Cannot read properties of undefined (reading '_createPrismaPromise')" at the
  // first tick. That is how activities-service crash-looped on the 98f548e1 cold start.
  const client = rawClient as unknown as {
    $queryRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  };
  const rows = (await client.$queryRaw`
    SELECT tenant_id FROM nexus_active_tenants(${sourceTable})
  `) as Array<{ tenant_id: string }>;
  return rows.map((row) => row.tenant_id);
}

/** True when the current call stack is inside {@link runCrossTenant}. */
export function isCrossTenant(): boolean {
  return crossTenantAls.getStore() !== undefined;
}

/**
 * Models that are tenant-less by construction and must never be tenant-scoped
 * (no `tenantId` column): migration bookkeeping / health / global infra. Merged
 * into every service's `skipModels` so fail-closed enforcement can never throw
 * for these, regardless of per-service config. Note: raw `$queryRaw` health
 * probes and Prisma migrations do NOT flow through this model extension at all,
 * so bootstrap is unaffected — this set is defense-in-depth for the rare model
 * op against a global table.
 */
export const DEFAULT_SKIP_TENANT_MODELS: ReadonlySet<string> = new Set<string>([
  'HealthCheck',
  'SchemaMigration',
  'PrismaMigration',
]);

/**
 * Expand Prisma's compound-unique shorthand into its component fields.
 *
 * `findUnique({ where: { id_tenantId: { id, tenantId } } })` is valid ONLY on
 * findUnique. This extension remaps findUnique → findFirst, and findFirst
 * rejects that key with `Unknown argument 'id_tenantId'` — so before this
 * function existed, every compound-unique lookup through the extension threw.
 * (That silently killed notification-service's entire consumer path: each write
 * threw, retried 3x, and was dropped, while the service reported healthy.)
 *
 * Detection is exact, not heuristic: a key is treated as compound-unique only
 * when its own name equals its inner keys joined by `_` — precisely how Prisma
 * generates these names. A JSON column that happens to be named `foo_bar` and
 * holds a nested filter will not match, so it is left untouched.
 */
export function flattenCompoundUniqueWhere(
  where: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(where)) {
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      key.includes('_') &&
      Object.keys(value as Record<string, unknown>).join('_') === key
    ) {
      Object.assign(out, value as Record<string, unknown>);
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function mergeWhere(
  args: Record<string, unknown>,
  tenantId: string
): Record<string, unknown> {
  const where = (args.where as Record<string, unknown> | undefined) ?? {};
  // Flatten first: the caller may have used compound-unique shorthand, which the
  // findFirst we are about to delegate to cannot parse.
  return { ...args, where: { ...flattenCompoundUniqueWhere(where), tenantId } };
}

export function applyTenantArgs(
  operation: string,
  args: Record<string, unknown>,
  tenantId: string
): Record<string, unknown> {
  switch (operation) {
    case 'create':
      return { ...args, data: { ...(args.data as Record<string, unknown>), tenantId } };
    case 'createMany':
      if (Array.isArray(args.data)) {
        return {
          ...args,
          data: (args.data as Record<string, unknown>[]).map((d) => ({ ...d, tenantId })),
        };
      }
      return args;
    case 'update':
    case 'updateMany':
    case 'delete':
    case 'deleteMany':
    case 'findMany':
    case 'findFirst':
    case 'findFirstOrThrow':
    case 'count':
    case 'aggregate':
    case 'groupBy':
      return mergeWhere(args, tenantId);
    case 'upsert':
      return {
        ...args,
        where: { ...(args.where as Record<string, unknown>), tenantId },
        create: { ...(args.create as Record<string, unknown>), tenantId },
      };
    default:
      return args;
  }
}

export function delegateName(model: string): string {
  return model.charAt(0).toLowerCase() + model.slice(1);
}

export interface TenantExtensionOptions {
  /** Returns the current tenantId from AsyncLocalStorage or request context. */
  getTenantId: () => string | undefined;
  /** Model names that should skip tenant injection (e.g. global tables). */
  skipModels?: Set<string>;
  /**
   * Fail-closed (RR-H2): when true (the default), a tenant-scoped model
   * operation with no tenantId in context throws {@link TenantContextError}
   * instead of running unscoped. Set `false` (or env
   * `NEXUS_TENANT_ENFORCEMENT=off`) only as an emergency rollback to the legacy
   * fail-open behavior; doing so re-opens the cross-tenant leak this guards.
   */
  failClosed?: boolean;
}

/**
 * Creates a Prisma client extension that automatically injects `tenantId`
 * into all queries. Remaps `findUnique` → `findFirst` and
 * `findUniqueOrThrow` → `findFirstOrThrow` so composite unique constraints
 * that include `tenantId` work correctly.
 */
export function createTenantPrismaExtension<T extends PrismaClientLike>(
  base: T,
  opts: TenantExtensionOptions
) {
  const { getTenantId, skipModels = new Set() } = opts;
  // Fail-closed by default (RR-H2). An env kill-switch allows an operator to
  // revert the whole fleet to the legacy fail-open behavior without a code
  // change if enforcement ever regresses in production.
  const envOff = /^(off|open|false|0|disabled)$/i.test(
    process.env.NEXUS_TENANT_ENFORCEMENT ?? ''
  );
  const failClosed = opts.failClosed ?? !envOff;
  // Merge caller allowlist with the always-tenant-less defaults.
  const skip = new Set<string>([...DEFAULT_SKIP_TENANT_MODELS, ...skipModels]);

  return {
    query: {
      $allModels: {
        async $allOperations({
          model,
          operation,
          args,
          query,
        }: {
          model: string;
          operation: string;
          args: unknown;
          query: (a: unknown) => Promise<unknown>;
        }) {
          if (skip.has(model)) {
            return query(args);
          }
          // Explicitly-declared cross-tenant work (see runCrossTenant). Checked
          // BEFORE the tenantId lookup so a sweep does not need a fake tenant.
          if (crossTenantAls.getStore()) {
            return query(args);
          }
          const tenantId = getTenantId();
          if (!tenantId) {
            // FAIL CLOSED: never run a tenant-scoped query unscoped. Throwing
            // surfaces the missing-context bug instead of leaking across tenants.
            if (failClosed) {
              throw new TenantContextError(model, operation);
            }
            return query(args);
          }

          const d = (base as unknown as Record<string, unknown>)[delegateName(model) as string] as {
            findFirst?: (a: unknown) => Promise<unknown>;
            findFirstOrThrow?: (a: unknown) => Promise<unknown>;
          };

          if (operation === 'findUnique' && d.findFirst) {
            return d.findFirst(mergeWhere(args as Record<string, unknown>, tenantId));
          }
          if (operation === 'findUniqueOrThrow' && d.findFirstOrThrow) {
            return d.findFirstOrThrow(mergeWhere(args as Record<string, unknown>, tenantId));
          }

          return query(applyTenantArgs(operation, args as Record<string, unknown>, tenantId));
        },
      },
    },
  };
}
