/**
 * The one way a sweep reads across tenants.
 *
 * A background worker has no request and no tenant, and some of them must see
 * every tenant's rows by design: the SLA breach scan, the outbox drain, the
 * renewal sweep. The tenant accessor refuses those by construction, correctly,
 * because a query that matches nothing looks exactly like an empty table and a
 * query that matches everything looks exactly like a working one.
 *
 * So a sweep gets its own database identity. `nexus_sweeper` is a NOBYPASSRLS
 * role whose cross-tenant reach is a permissive policy on a named list of
 * tables, installed by the sweeper migrations: `20261212000000_sweeper_role.sql`
 * creates the role in every posture, and `20261212000010_sweeper_table_grants.sql`
 * grants SELECT and the per-table policies where tenant isolation is installed. That is the same shape
 * `nexus_relay` uses for the outbox, and it is role-bound rather than
 * flag-bound because a role cannot be adopted by a statement: a policy keyed on
 * a session setting protects nothing against the code that sets the setting.
 *
 * WHY ONE ROLE AND NOT ONE PER SWEEP: twelve hand-rolled roles is twelve places
 * for the mechanism to drift, and each would need its own escape recorded in the
 * tenant-binding gate's marker baseline. One accessor is one marker, one grant
 * list, one thing to review. The cost is that the role's grants are the union of
 * what every sweep needs, which is a deliberately accepted blast radius: a
 * mistake in the union is fleet-wide, where twelve roles would have contained it
 * to one sweep.
 *
 * WHAT THIS CANNOT PREVENT: passing the sweeper client into a request path. It
 * carries no tenant, so its queries succeed unscoped, which is precisely what it
 * is for. The type system cannot tell the two callers apart, so the guard is that
 * the client is constructed in one file, that file carries the gate's
 * `tenant-binding: cross-tenant` marker, and the marker count may only fall.
 */
import { currentTenantScope } from './tenant-scope.js';

declare const crossTenantBrand: unique symbol;

/**
 * A client that is explicitly cross-tenant.
 *
 * The brand is the whole reason this is not a plain `T`. A sweeper client and a
 * tenant-scoped client have the same Prisma shape, so nothing stops one being
 * passed where the other is expected, and the failure is silent in both
 * directions: a sweeper in a request path reads every tenant, and a scoped client
 * in a sweep throws on the first tick. With the brand, neither assignment
 * typechecks. A service that genuinely needs both writes the cast, and a cast is
 * visible in a diff, which is all this needs to be: the mistake has to be written
 * down rather than made by habit.
 */
export type CrossTenantClient<T> = T & { readonly [crossTenantBrand]: 'cross-tenant' };

/** A table this sweep may touch, and exactly the privileges it uses. */
export interface CrossTenantTable {
  /** The table as Postgres spells it, quoted in the grant list. */
  readonly table: string;
  /** Table-wide privileges. Checked with has_table_privilege at startup. */
  readonly privileges: ReadonlyArray<'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE'>;
  /**
   * Column-scoped UPDATE grants, checked with has_column_privilege.
   *
   * Prefer these over a table-wide UPDATE wherever the sweep writes one or two
   * columns. A claim like `updateMany({ data: { slaBreached, slaBreachedAt } })`
   * needs UPDATE on exactly those columns, so granting the table lets a sweeper
   * rewrite a record's stage, its playbook or its tenant, and granting the columns
   * makes that fail at the database instead of succeeding quietly.
   *
   * `updatedAt` belongs in the list: Prisma's `@updatedAt` puts it in the SET
   * clause, and a grant without it fails the claim with 42501.
   *
   * Declaring this together with a table-wide UPDATE is refused: the wider grant
   * would make the column list a comment.
   */
  readonly updateColumns?: ReadonlyArray<string>;
}

/**
 * What a sweeper needs from a logger, and no more.
 *
 * This option used to demand pino's full `Logger`, so every caller had to hand
 * one over even though the sweeper logs exactly one line. approval-service's
 * escalation worker passes its own `LoggerLike`, and that mismatch compiled
 * nowhere until the isolation stack was compiled as a whole. The over-constraint
 * was here, so it is narrowed here rather than widened at every caller.
 */
export interface CrossTenantLogger {
  info: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
}

export interface CrossTenantOptions {
  /**
   * Why this sweep must see every tenant's rows. Required, and it is the audit
   * record: the same string that used to be a decorative argument to
   * `runCrossTenant` is now the argument that constructs the client, so there is
   * no way to hold one without saying why.
   */
  readonly purpose: string;
  /** Every table it may touch. Required, non-empty, checked against the grants. */
  readonly tables: ReadonlyArray<CrossTenantTable>;
  /** Optional, for the startup line that records what was verified. */
  readonly log?: CrossTenantLogger;
}

/**
 * The sweep is misconfigured, and the process should not serve.
 *
 * Distinct from a query error on purpose: this is thrown at startup, before the
 * first tick, because every failure it reports - no URL, no purpose, no tables,
 * a table the role cannot read - is a condition that will not fix itself and
 * would otherwise surface as a sweep that quietly does nothing.
 */
export class CrossTenantConfigError extends Error {
  readonly code = 'CROSS_TENANT_MISCONFIGURED';
  constructor(message: string) {
    super(message);
    this.name = 'CrossTenantConfigError';
  }
}

/** The minimum client shape this accessor needs. */
export interface CrossTenantPrisma {
  $queryRawUnsafe: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
  $disconnect: () => Promise<void>;
}

const VALID_PRIVILEGES = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);

function validate(options: CrossTenantOptions): void {
  if (typeof options.purpose !== 'string' || options.purpose.trim().length < 12) {
    throw new CrossTenantConfigError(
      'createCrossTenantClient requires a purpose of at least twelve characters. It is the audit record for a sweep that reads every tenant, and an empty string is how that record gets lost.'
    );
  }
  if (!Array.isArray(options.tables) || options.tables.length === 0) {
    throw new CrossTenantConfigError(
      'createCrossTenantClient requires a non-empty tables list. A sweep that cannot name the tables it reads cannot be reviewed against the grants, and the grant list is the whole control.'
    );
  }
  for (const entry of options.tables) {
    if (!entry || typeof entry.table !== 'string' || entry.table.trim().length === 0) {
      throw new CrossTenantConfigError('every entry in tables needs a table name');
    }
    if (!Array.isArray(entry.privileges) || entry.privileges.length === 0) {
      throw new CrossTenantConfigError(
        `tables entry '${entry.table}' declares no privileges; declare what the sweep uses so the grant check means something`
      );
    }
    for (const privilege of entry.privileges) {
      if (!VALID_PRIVILEGES.has(privilege)) {
        throw new CrossTenantConfigError(
          `tables entry '${entry.table}' declares '${privilege}', which is not one of SELECT, INSERT, UPDATE, DELETE`
        );
      }
    }
    if (entry.updateColumns !== undefined) {
      if (!Array.isArray(entry.updateColumns) || entry.updateColumns.length === 0) {
        throw new CrossTenantConfigError(
          `tables entry '${entry.table}' declares updateColumns with no columns; omit it for a read-only table`
        );
      }
      if (entry.privileges.includes('UPDATE')) {
        throw new CrossTenantConfigError(
          `tables entry '${entry.table}' declares a table-wide UPDATE and updateColumns together. The table-wide grant makes the column list a comment; declare only the columns the sweep writes.`
        );
      }
      for (const column of entry.updateColumns) {
        if (typeof column !== 'string' || column.trim().length === 0) {
          throw new CrossTenantConfigError(`tables entry '${entry.table}' has an empty column name in updateColumns`);
        }
      }
    }
  }
}

/**
 * Check every declared table and privilege against the database, as the role
 * that will run the sweep. Fails the process rather than the first row.
 */
async function assertGrants(client: CrossTenantPrisma, options: CrossTenantOptions): Promise<void> {
  const problems: string[] = [];
  for (const entry of options.tables) {
    for (const privilege of entry.privileges) {
      // format('%I') quotes the identifier. Without it Postgres lowercases the
      // argument and looks for `blueprintrecordstate`, which does not exist, so
      // every check against a Prisma table (all of them PascalCase) raised 42P01
      // instead of answering. Found the first time this ran against a real schema.
      const rows = await client.$queryRawUnsafe<Array<{ ok: boolean; role: string }>>(
        "SELECT has_table_privilege(current_user, format('%I', $1), $2) AS ok, current_user AS role",
        entry.table,
        privilege
      );
      const result = Array.isArray(rows) ? rows[0] : undefined;
      if (!result || result.ok !== true) {
        problems.push(`${privilege} on "${entry.table}"`);
      }
    }
  }
  for (const entry of options.tables) {
    for (const column of entry.updateColumns ?? []) {
      const rows = await client.$queryRawUnsafe<Array<{ ok: boolean }>>(
        "SELECT has_column_privilege(current_user, format('%I', $1), $2, $3) AS ok",
        entry.table,
        column,
        'UPDATE'
      );
      const result = Array.isArray(rows) ? rows[0] : undefined;
      if (!result || result.ok !== true) {
        problems.push(`UPDATE on "${entry.table}"."${column}"`);
      }
    }
  }
  if (problems.length > 0) {
    throw new CrossTenantConfigError(
      `the sweeper role cannot do what this sweep declares: ${problems.join(', ')}. ` +
        'Grant it in the migration that owns the role rather than widening the role here, and re-run. ' +
        'A sweep that starts without its grants breaches nothing and reports nothing, which is why this is fatal at startup.'
    );
  }
}

/**
 * Build a client that connects as the sweeper role, after proving it can do the
 * work it declares.
 *
 * Resolves only when every declared privilege is present. Throws
 * {@link CrossTenantConfigError} for a missing `SWEEPER_DATABASE_URL`, an empty
 * purpose, an empty table list, or a missing grant. It never falls back to the
 * service's own database URL: a sweep running as `nexus_app` is the failure this
 * mechanism exists to prevent, and a fallback would make it silent.
 */
export async function createCrossTenantClient<T extends CrossTenantPrisma>(
  createClient: (url: string) => T,
  options: CrossTenantOptions
): Promise<CrossTenantClient<T>> {
  validate(options);

  const url = process.env.SWEEPER_DATABASE_URL;
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new CrossTenantConfigError(
      'SWEEPER_DATABASE_URL is not set, so this sweep cannot connect as the sweeper role. ' +
        'It is deliberately not defaulted to the service database: a sweep on the application role reads every tenant with no policy in front of it.'
    );
  }

  // A request path has a tenant bound; a worker does not. Refusing when one is
  // present turns "used in a request" into a crash instead of a silent
  // cross-tenant read, and it costs nothing.
  const ambient = currentTenantScope();
  if (ambient?.tenantId) {
    throw new CrossTenantConfigError(
      `createCrossTenantClient was called with tenant '${ambient.tenantId}' bound in the current scope. ` +
        'A cross-tenant client belongs to a worker, which has no tenant; in a request path it would read every tenant while looking like it worked. ' +
        'Use the tenant-scoped client there.'
    );
  }

  const expectedRole = (() => {
    try {
      return decodeURIComponent(new URL(url).username);
    } catch {
      return '';
    }
  })();
  if (expectedRole.length === 0) {
    throw new CrossTenantConfigError('SWEEPER_DATABASE_URL has no user in it, so the sweeper role cannot be identified');
  }

  const client = createClient(url);
  // has_table_privilege answers for whoever is connected. A sweeper URL pointed at
  // the application role would pass every grant check and then run with app-role
  // rights, which is the quiet failure this whole mechanism exists to prevent.
  const who = await client.$queryRawUnsafe<Array<{ current_user: string }>>('SELECT current_user');
  const connectedAs = Array.isArray(who) ? who[0]?.current_user : undefined;
  if (connectedAs !== expectedRole) {
    throw new CrossTenantConfigError(
      `SWEEPER_DATABASE_URL names '${expectedRole}' but the connection authenticated as '${connectedAs ?? 'unknown'}'. ` +
        'Refusing: a sweeper that connects as another role passes its grant checks and then runs with that role\'s rights.'
    );
  }
  await assertGrants(client, options);
  options.log?.info(
    {
      purpose: options.purpose,
      tables: options.tables.map((entry) => `${entry.table}:${entry.privileges.join('+')}`),
    },
    'cross-tenant sweeper client verified against its grants'
  );
  // The brand is a compile-time marker only; the object is the client.
  return client as CrossTenantClient<T>;
}
