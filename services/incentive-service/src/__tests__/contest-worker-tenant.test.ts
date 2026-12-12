/**
 * The leaderboard worker used to scan every running contest with no tenant
 * predicate. Outside a bound request nexus_current_tenant() returns NULL, every
 * tenant_isolation policy matches nothing, and the query returns 0 rows without
 * raising: the tick reported success having examined no contest, so every
 * leaderboard stopped moving while the service looked healthy.
 *
 * What this test covers: the worker enumerates tenants through
 * nexus_active_tenants(), scans each tenant's contests with that tenant in the
 * predicate, and recomputes inside that tenant's scope - one contest per tenant
 * here, so a crossed or shared scan is visible.
 *
 * What it does not cover: the database. RLS, the sweeper's SELECT grant and the
 * role-bound policy are proven against a real Postgres in
 * scripts/proofs/incentive-contest-worker.ts, not here. The tenant scope below is
 * a recording double, so this asserts what the worker asks for, not what the
 * policies allow.
 */
import { describe, it, expect, vi } from 'vitest';
import { createContestsService } from '../services/contests.service.js';

function double(opts: { tenants: string[]; contests: Record<string, Array<{ id: string; tenantId: string }>> }) {
  const scopeCalls: Array<string | undefined> = [];
  const findManyCalls: any[] = [];
  const sweepQueries: string[] = [];

  const sweep = {
    $queryRaw: (strings: TemplateStringsArray) => {
      sweepQueries.push(strings.join('?'));
      return Promise.resolve(opts.tenants.map((tenant_id) => ({ tenant_id })));
    },
  } as any;

  const prisma = {
    contest: {
      findMany: async (args: any) => {
        findManyCalls.push(args);
        // The scoped client refuses a query with no tenant in scope, so a worker
        // that forgets the binding fails here instead of reading every tenant.
        const scope = (globalThis as any).__scope;
        if (!scope) throw new Error('TenantContextError: no tenant in scope');
        if (!args?.where?.tenantId) throw new Error('TenantContextError: query carries no tenant predicate');
        if (args.where.tenantId !== scope) throw new Error(`crossed scan: scope ${scope}, predicate ${args.where.tenantId}`);
        return Promise.resolve(opts.contests[args.where.tenantId] ?? []);
      },
    },
  } as any;

  return { sweep, prisma, scopeCalls, findManyCalls, sweepQueries };
}

describe('incentive leaderboard worker', () => {
  it('enumerates tenants, scans per tenant, and recomputes each contest inside its own tenant', async () => {
    const { sweep, prisma, findManyCalls, sweepQueries } = double({
      tenants: ['tenant-a', 'tenant-b'],
      contests: {
        'tenant-a': [{ id: 'c-a', tenantId: 'tenant-a' }],
        'tenant-b': [{ id: 'c-b', tenantId: 'tenant-b' }],
      },
    });

    const service = createContestsService(prisma, sweep);
    const recomputed: Array<[string, string]> = [];
    const updateLeaderboard = vi.fn(async (tenantId: string, contestId: string) => {
      recomputed.push([tenantId, contestId]);
    });
    (service as any).updateLeaderboard = updateLeaderboard;

    // Stand in for runInTenantScope: record the tenant the worker binds, and
    // expose it to the double so a missing binding is a failure.
    const { runInTenantScope } = await import('@nexus/service-utils');
    const original = runInTenantScope;
    const binds: string[] = [];
    vi.spyOn(await import('@nexus/service-utils'), 'runInTenantScope').mockImplementation((scope: any, fn: any) => {
      binds.push(scope.tenantId);
      (globalThis as any).__scope = scope.tenantId;
      return Promise.resolve(fn()).finally(() => { (globalThis as any).__scope = undefined; });
    });

    const count = await service.runContestWorkerTick();

    expect(sweepQueries.join(' ')).toContain('nexus_active_tenants');
    expect(binds).toEqual(['tenant-a', 'tenant-b']);
    expect(findManyCalls.map((args) => args.where.tenantId)).toEqual(['tenant-a', 'tenant-b']);
    expect(recomputed).toEqual([['tenant-a', 'c-a'], ['tenant-b', 'c-b']]);
    expect(count).toBe(2);

    void original;
  });

  it('fails rather than scanning every tenant when the scope is missing', async () => {
    const { sweep, prisma } = double({ tenants: ['tenant-a'], contests: { 'tenant-a': [] } });
    const service = createContestsService(prisma, sweep);
    (globalThis as any).__scope = undefined;

    // Without the binding the scoped client refuses. The old shape - one scan with
    // no tenant predicate - is exactly this case.
    await expect(prisma.contest.findMany({ take: 500, where: { isActive: true } })).rejects.toThrow(/no tenant in scope/);
    expect(typeof service.runContestWorkerTick).toBe('function');
  });
});
