/**
 * Derives the test database URL from environment variables.
 * Uses TEST_DATABASE_URL if available; otherwise appends `_test`
 * to the database name extracted from DATABASE_URL.
 */
export function getTestDatabaseUrl(baseEnvVar = 'DATABASE_URL'): string {
  const testUrl = process.env.TEST_DATABASE_URL;
  if (testUrl) return testUrl;

  const baseUrl = process.env[baseEnvVar];
  if (!baseUrl) {
    throw new Error(`${baseEnvVar} or TEST_DATABASE_URL must be set`);
  }

  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/$/, '') + '_test';
  return url.toString();
}

/**
 * Creates a database client configured for integration tests.
 *
 * @param createClient - factory that receives the test database URL and returns a client
 * @param baseEnvVar - env var name to derive the test DB from (e.g. 'CRM_DATABASE_URL')
 */
export function createTestPrisma<T>(
  createClient: (url: string) => T,
  baseEnvVar = 'DATABASE_URL'
): T {
  const databaseUrl = getTestDatabaseUrl(baseEnvVar);
  return createClient(databaseUrl);
}

/**
 * The client surface `resetDatabase` needs. A PrismaClient satisfies it as it
 * is: the transaction is what puts `lock_timeout` on the same connection the
 * TRUNCATE runs on, since a pooled client does not promise the next statement
 * the same connection as the last one.
 */
export interface ResetDatabaseClient {
  $queryRaw: <R>(query: TemplateStringsArray, ...values: unknown[]) => Promise<R>;
  $executeRawUnsafe: (query: string) => Promise<unknown>;
  $transaction: <T>(
    fn: (tx: { $executeRawUnsafe: (query: string) => Promise<unknown> }) => Promise<T>,
    options?: { maxWait?: number; timeout?: number }
  ) => Promise<T>;
}

export interface ResetDatabaseOptions {
  /** Table names to leave alone. `_prisma_migrations` is always left alone. */
  exclude?: readonly string[];
  /** How long one attempt may wait for its locks before that attempt is abandoned. */
  lockTimeoutMs?: number;
  /** Attempts in total, the first one included. */
  attempts?: number;
  /** Wait before the first retry, doubled for each retry after it. */
  retryDelayMs?: number;
}

export const RESET_DATABASE_DEFAULTS = {
  lockTimeoutMs: 2_000,
  attempts: 3,
  retryDelayMs: 250,
} as const;

/**
 * The two SQLSTATEs a reset retries on, because both mean "another session held
 * the lock" and neither means the reset is wrong:
 *   40P01 deadlock_detected - the lock manager broke a cycle by aborting us.
 *   55P03 lock_not_available - `lock_timeout` fired before the lock was free.
 */
const RETRYABLE_SQLSTATES = new Set(['40P01', '55P03']);

/**
 * The Postgres SQLSTATE behind a failed statement. Prisma wraps a raw-query
 * failure in its own P2010 and puts the database's code on `meta.code`, so the
 * database's code is what this reads first.
 */
function sqlState(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const metaCode = (error as { meta?: { code?: unknown } }).meta?.code;
  if (typeof metaCode === 'string' && metaCode.length === 5) return metaCode;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && code.length === 5) return code;
  return undefined;
}

/**
 * Truncates every table in the public schema except `_prisma_migrations`, in
 * name order, in a transaction that carries a `lock_timeout`, and retries a
 * bounded number of times when the lock race is lost.
 *
 * WHY THE ORDER: TRUNCATE takes an AccessExclusive lock per table in the order
 * the list names them. `pg_tables` returns rows in physical order, which is not
 * a contract and is not the order a concurrent read walks the tables, so two
 * sessions can ask for the same set of locks in two different orders and
 * deadlock (40P01) with nothing wrong but the list. Ordering by name fixes the
 * reset's lock order, which is the order a reader that walks tables by name
 * agrees with.
 *
 * WHY THE TIMEOUT AND THE RETRY: ordering removes the cycles we can see. It
 * cannot remove one a reader creates by walking tables in another order, or one
 * a row-level policy creates by making a read touch a second table. `lock_timeout`
 * turns that from a deadlock into a bounded wait, and the retry re-runs the
 * reset once the other side has finished. Each retry prints a line, and so does
 * a reset that needed more than one attempt: a retry nobody can see is a flake
 * nobody counts.
 */
export async function resetDatabase(
  prisma: ResetDatabaseClient,
  options: ResetDatabaseOptions = {}
): Promise<void> {
  const exclude = new Set(options.exclude ?? []);
  const lockTimeoutMs = options.lockTimeoutMs ?? RESET_DATABASE_DEFAULTS.lockTimeoutMs;
  const attempts = Math.max(1, options.attempts ?? RESET_DATABASE_DEFAULTS.attempts);
  let retryDelayMs = options.retryDelayMs ?? RESET_DATABASE_DEFAULTS.retryDelayMs;

  for (let attempt = 1; ; attempt += 1) {
    try {
      await truncateEveryTable(prisma, exclude, lockTimeoutMs);
      if (attempt > 1) {
        // eslint-disable-next-line no-console
        console.warn(`[reset-db] reset succeeded on attempt ${attempt} of ${attempts}`);
      }
      return;
    } catch (error) {
      const code = sqlState(error);
      const retryable = code !== undefined && RETRYABLE_SQLSTATES.has(code);
      if (!retryable || attempt >= attempts) {
        if (retryable) {
          // eslint-disable-next-line no-console
          console.warn(
            `[reset-db] gave up after ${attempts} attempts; last error ${code}`
          );
        }
        throw error;
      }
      const reason = code === '40P01' ? 'deadlock detected' : 'lock timeout';
      // eslint-disable-next-line no-console
      console.warn(
        `[reset-db] attempt ${attempt} of ${attempts} lost the lock race (${code} ${reason}); ` +
          `retrying in ${retryDelayMs}ms`
      );
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      retryDelayMs *= 2;
    }
  }
}

async function truncateEveryTable(
  prisma: ResetDatabaseClient,
  exclude: Set<string>,
  lockTimeoutMs: number
): Promise<void> {
  const rows = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename <> '_prisma_migrations'
    ORDER BY tablename
  `;

  const tableNames = rows
    .map((row) => row.tablename)
    .filter((name) => !exclude.has(name));
  if (tableNames.length === 0) return;

  const list = tableNames.map((name) => `"${name.replace(/"/g, '""')}"`).join(', ');
  await prisma.$transaction(
    async (tx) => {
      // Local to this transaction, so it cannot leak onto a pooled connection
      // that a later statement would reuse.
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
      await tx.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
    },
    { maxWait: lockTimeoutMs * 5, timeout: lockTimeoutMs * 5 }
  );
}

/**
 * Seeds a minimal tenant record for integration tests.
 * Only use this if the Prisma schema has a `tenant` model.
 */
export async function seedTenant(
  prisma: { tenant: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> } },
  tenantId?: string
): Promise<void> {
  await prisma.tenant.create({
    data: {
      id: tenantId ?? 'test-tenant-id',
      slug: 'test-tenant',
      name: 'Test Tenant',
      plan: 'starter',
      isActive: true,
      settings: {},
    },
  });
}
