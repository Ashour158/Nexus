import { Pool } from 'pg';

/**
 * Connection pool for the CRM reporting read replica.
 *
 * The sales reports below are aggregate queries over the CRM domain tables
 * ("Deal", "Stage", "Pipeline", "Activity", "User"). Those tables live in the
 * CRM database, so reporting-service reads them from a replica through
 * CRM_REPORTING_DATABASE_URL. Point that at a read-only replica: the pool
 * carries a statement timeout, and the credentials should be a read-only role.
 *
 * This deliberately does not fan out over CRM's HTTP API. The old report path
 * fetched a page of deals (the internal endpoint caps a page at 5,000 rows) and
 * summed them in Node, so a tenant with real volume got a truncated number
 * instead of an error.
 */

const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONNECTIONS = 4;

let pool: Pool | null = null;
let poolUrl: string | null = null;
let injected = false;

export function crmReadDatabaseUrl(): string | null {
  const url = process.env.CRM_REPORTING_DATABASE_URL?.trim();
  return url && url.length > 0 ? url : null;
}

export function isCrmReadConfigured(): boolean {
  return crmReadDatabaseUrl() !== null;
}

export function createCrmReadPool(connectionString: string): Pool {
  const max = Number(process.env.CRM_REPORTING_POOL_MAX ?? DEFAULT_MAX_CONNECTIONS);
  const statementTimeout = Number(
    process.env.CRM_REPORTING_STATEMENT_TIMEOUT_MS ?? DEFAULT_STATEMENT_TIMEOUT_MS
  );
  return new Pool({
    connectionString,
    max: Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_CONNECTIONS,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout:
      Number.isFinite(statementTimeout) && statementTimeout > 0
        ? statementTimeout
        : DEFAULT_STATEMENT_TIMEOUT_MS,
    application_name: 'reporting-service-crm-read',
  });
}

export function getCrmReadPool(): Pool | null {
  // A pool injected by a test is used as-is, whatever the environment says.
  if (injected) return pool;
  const url = crmReadDatabaseUrl();
  if (!url) return null;
  if (!pool || poolUrl !== url) {
    const previous = pool;
    pool = createCrmReadPool(url);
    poolUrl = url;
    if (previous) void previous.end().catch(() => undefined);
  }
  return pool;
}

/** Test seam: inject a pool (or a fake) without touching the environment. */
export function setCrmReadPoolForTests(next: Pool | null): void {
  pool = next;
  poolUrl = next ? 'injected' : null;
  injected = next !== null;
}

export async function closeCrmReadPool(): Promise<void> {
  const current = pool;
  pool = null;
  poolUrl = null;
  injected = false;
  if (current) await current.end().catch(() => undefined);
}
