/**
 * Provision a tenant-scoped table for an isolation test, on the owner connection.
 *
 * WHY THIS EXISTS
 * The isolation cases run only when both NEXUS_TEST_ISOLATION_DATABASE_URL and
 * NEXUS_TEST_ISOLATION_APP_DATABASE_URL are set, and the Tests job sets both on
 * purpose: `nexus_isolation` plus the `nexus_isolation_probe` role. What that
 * database does not have is any service's tables, so a case that asks it for
 * `RecycleBinItem` fails with "table does not exist" — which is what happened to
 * the first version of these cases in CI.
 *
 * The alternative was to point the cases at a per-service database, which collides
 * with the probe role's grants, or to add a provisioning step to the Tests job,
 * which is a change to CI for the sake of a test. So each case creates the one
 * table it needs, with the columns its own Prisma query sends, and this helper
 * does the three things a table alone does not give:
 *
 *   1. ENABLE ROW LEVEL SECURITY, so the table is policied at all
 *   2. a `tenant_isolation` policy comparing "tenantId" to
 *      current_setting('app.current_tenant_id'), which is the exact expression the
 *      deployed policies use — a policy that compared something else would make the
 *      case pass for a reason the product does not have
 *   3. GRANT to the application role, because the probe role holds ALL on schema
 *      public but nothing on a table the owner creates afterwards
 *
 * WHAT IT DOES NOT DO: invent the column list. The caller passes the columns its
 * model sends, so the case still exercises the service's own query shape rather
 * than a fixture designed around it.
 */
export interface ProvisionTenantTableOptions {
  /** Table name, exactly as the service's Prisma model names it. */
  table: string;
  /**
   * SQL column definitions, quoted the way Prisma quotes them, for example
   * `"id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "recordId" TEXT`.
   */
  columns: string;
  /** The application connection string; its username is the role to grant to. */
  appUrl: string;
  /**
   * Type declarations to run before the table, for a model with an enum column.
   * Prisma casts the parameter to the enum's Postgres type by name, so the type has
   * to exist even when the column is declared as text: without it the create fails
   * with 42704 `type "public.ContestMetric" does not exist`, which is a failure
   * about the fixture rather than about the client under test.
   */
  types?: string[];
}

type Executor = { $executeRawUnsafe: (sql: string) => Promise<unknown> };

export async function provisionTenantTable(
  owner: Executor,
  options: ProvisionTenantTableOptions
): Promise<void> {
  const { table, columns, appUrl, types = [] } = options;
  const role = decodeURIComponent(new URL(appUrl).username);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(role)) {
    throw new Error(`provisionTenantTable: '${role}' is not a usable role name`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
    throw new Error(`provisionTenantTable: '${table}' is not a usable table name`);
  }
  // The tenant matrix runs against a migrated service database. Never replace
  // its policy with a fixture policy: the real grants and predicates are what
  // the suite must exercise. Only the shared probe database needs provisioning.
  if (role === 'nexus_app') return;
  // A policy is an AND of two conditions on purpose: USING decides which rows a
  // read may see, WITH CHECK decides which rows a write may create or leave. A
  // policy with only USING lets an unbound write land in any tenant, which is the
  // half of the defect these cases exist to catch.
  const tenantMatches = `"tenantId" = current_setting('app.current_tenant_id', true)`;
  for (const statement of [
    ...types,
    `CREATE TABLE IF NOT EXISTS "${table}" (${columns})`,
    `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`,
    `DROP POLICY IF EXISTS tenant_isolation ON "${table}"`,
    `CREATE POLICY tenant_isolation ON "${table}" USING (${tenantMatches}) WITH CHECK (${tenantMatches})`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${role}"`,
  ]) {
    await owner.$executeRawUnsafe(statement);
  }
}
