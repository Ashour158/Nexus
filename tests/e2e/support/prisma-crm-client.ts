/**
 * The crm-service Prisma client, with a pool that can survive this process.
 *
 * services/crm-service/src/prisma.ts pins `connectionLimit: 3` for its base
 * client. Three is a per-service number sized for one service in one process.
 * The walk runs three services in one process, and crm's post-write
 * data-quality refreshes are fire-and-forget: after a lead conversion, three of
 * them each open a tenant-scoped transaction and then write to the outbox
 * through the extension, which needs a second connection. Three transactions
 * holding three connections while all three wait for a fourth is a self-
 * deadlock, and it leaves the pool permanently empty - the next read times out
 * with "connection limit: 3".
 *
 * Measured at the shipped limit of 3 (tests/e2e/pool-probe.e2e.test.ts, real
 * buildServer, real Postgres): ONE lead conversion returns 200 in 100ms and
 * then every read for the next 10.0s takes 10.0s - the pool is empty for
 * poolTimeout after a single conversion. At 4 concurrent conversions the first
 * requests fail with 500 (the P2024 never reaches the response body). It
 * recovers on its own in ~10s; no restart.
 *
 * So the walk raises the pool and says so. Raising it is an infrastructure
 * number, not a behaviour: every query, transaction and extension stays exactly
 * as it ships. Set E2E_CRM_CONNECTION_LIMIT=shipped to measure the real thing.
 */

const real = await import(
  new URL('../../../node_modules/.prisma/crm-client/index.js', import.meta.url).href
);

/**
 * `shipped` means "do not rewrite the URL at all", so the client keeps whatever
 * pool the service asked for (crm-service asks for 3). The pool probe uses it;
 * the walk raises the pool so the walk can finish.
 */
const RAW_LIMIT = process.env.E2E_CRM_CONNECTION_LIMIT ?? '20';
const CONNECTION_LIMIT = RAW_LIMIT === 'shipped' ? null : Number(RAW_LIMIT);

function withPool(options: any): any {
  const url = options?.datasources?.db?.url;
  if (typeof url !== 'string' || CONNECTION_LIMIT === null) return options;
  const parsed = new URL(url);
  parsed.searchParams.set('connection_limit', String(CONNECTION_LIMIT));
  parsed.searchParams.set('pool_timeout', '20');
  return { ...options, datasources: { ...options.datasources, db: { ...options.datasources.db, url: parsed.toString() } } };
}

export class PrismaClient extends (real.PrismaClient as any) {
  constructor(options: any = {}) {
    super(withPool(options));
  }
}

export const Prisma = real.Prisma;
export default { PrismaClient };
