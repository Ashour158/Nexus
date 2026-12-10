/**
 * The tenant-scoped client under connection-pool pressure, against a real
 * database.
 *
 * WHAT THIS PROVES
 *   Every operation on the scoped client opens its own interactive transaction.
 *   Prisma's default for how long that transaction may wait for a pooled
 *   connection is 2000 ms, while these services configure pool_timeout=10 s, so
 *   before this was fixed a scoped service under load returned 500s (P2028,
 *   "Unable to start a transaction in the given time") in exactly the conditions
 *   where the raw client it replaced would have queued and served.
 *
 *   The shape is the one that failed in the field: a list endpoint that issues
 *   TWO operations per request (a count and a findMany, in a Promise.all), 40
 *   concurrent requests on a pool of 5, each statement 200 ms. That is 80
 *   transactions competing for 5 connections, and the tail of the queue waits
 *   about three seconds for one.
 *   Case 1 (the fix): with the client's default budget all 40 requests succeed.
 *   Case 2 (the control, and what makes case 1 mean something): the same 80
 *   transactions with maxWaitMs pinned back to Prisma's 2000 ms default fail
 *   with P2028. If case 2 ever passes, case 1 is not proving anything.
 *
 * WHY IT LIVES HERE rather than in packages/service-utils: the proof needs a
 * generated Prisma client and a real pool, and this service is where both exist.
 * The query is raw SQL on purpose, so the test needs no seeded rows and no
 * schema of its own; only the connection matters.
 *
 * Requires one URL, pointing at any database this service's role can reach, with
 * the pool pinned in the URL so the test is not measuring the machine's default:
 *   ACTIVITIES_TEST_POOL_DATABASE_URL=postgresql://user:pw@127.0.0.1:5432/db?connection_limit=5&pool_timeout=10
 * With it unset the suite skips, so it never passes for the wrong reason.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/activities-client/index.js';

const POOL_URL = process.env.ACTIVITIES_TEST_POOL_DATABASE_URL ?? '';
const describeWithDb = POOL_URL ? describe : describe.skip;

const CONCURRENCY = 40;
// count(*) around pg_sleep: pg_sleep returns void, which Prisma cannot
// deserialize, and the point is the 200 ms, not the result shape.
const SLOW_QUERY = 'SELECT count(*) FROM (SELECT pg_sleep(0.2)) AS slow';

describeWithDb('tenant-scoped client under pool pressure', () => {
  let client: PrismaClient;

  beforeAll(() => {
    client = new PrismaClient({ datasources: { db: { url: POOL_URL } }, log: ['error'] });
  });

  afterAll(async () => {
    await client?.$disconnect();
  });

  /** One request = two scoped operations in parallel, like count + findMany. */
  const oneRequest = (scoped: any) =>
    Promise.all([
      scoped.$queryRawUnsafe(SLOW_QUERY),
      scoped.$queryRawUnsafe(SLOW_QUERY),
    ]);

  const hammer = async (maxWaitMs?: number) => {
    const scoped = createTenantScopedClient(
      client,
      maxWaitMs === undefined ? {} : { maxWaitMs }
    ) as any;
    const results = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, () =>
        runInTenantScope({ tenantId: 'tenant-a', userId: 'user-a' }, () => oneRequest(scoped))
      )
    );
    return {
      ok: results.filter((r) => r.status === 'fulfilled').length,
      failures: results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason),
    };
  };

  it('serves all 40 concurrent requests with the default budget', async () => {
    const { ok, failures } = await hammer();
    const detail = failures.map((f: any) => `${f?.code ?? f?.name}: ${String(f?.message).slice(0, 120)}`);
    expect({ ok, detail }).toEqual({ ok: CONCURRENCY, detail: [] });
  }, 120_000);

  it('control: the same 40 requests fail with P2028 when maxWait is pinned to 2 s', async () => {
    const { ok, failures } = await hammer(2_000);
    expect(failures.length).toBeGreaterThan(0);
    expect(ok).toBeLessThan(CONCURRENCY);
    expect(failures.some((f: any) => f?.code === 'P2028')).toBe(true);
  }, 120_000);
});
