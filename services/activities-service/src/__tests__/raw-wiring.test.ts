/**
 * The two call sites that run with no tenant bound get the raw client.
 *
 * The health probe's SELECT 1 and the reminders poller's nexus_active_tenants() both run
 * outside a tenant scope, and both fail quietly on the scoped client: the probe answers
 * 503 and the poller's tick catches the throw, warns, and finds nothing while the service
 * reports healthy. This pins the wiring, so a conversion that hands either one the scoped
 * client fails here rather than at the next cold start.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { checkDatabase, rawClientOf } from '@nexus/service-utils';
import { activeTenants } from '@nexus/service-utils/prisma-tenant';

vi.mock('../../../../node_modules/.prisma/activities-client/index.js', () => ({
  PrismaClient: vi.fn(function () {
    return {
      $queryRaw: vi.fn(async () => [{ tenant_id: 'tenant-a' }]),
      $executeRawUnsafe: vi.fn(async () => 0),
      $on: vi.fn(),
      $transaction: vi.fn(async (arg: unknown) =>
        typeof arg === 'function' ? (arg as (tx: unknown) => Promise<unknown>)({}) : Promise.resolve([])
      ),
    };
  }),
}));

describe('activities raw wiring', () => {
  let prisma: any;
  let rawPrisma: any;

  beforeAll(async () => {
    vi.stubEnv('ACTIVITIES_DATABASE_URL', 'postgresql://test:test@127.0.0.1:5432/activities_test');
    const mod = await import('../prisma.js');
    prisma = mod.createActivitiesPrisma();
    rawPrisma = rawClientOf(prisma);
  });

  it('the health probe answers ok on the raw client', async () => {
    expect((await checkDatabase(rawPrisma)).ok).toBe(true);
  });

  it('the health probe given the scoped client is refused by name', async () => {
    const check = await checkDatabase(prisma as never);
    expect(check.ok).toBe(false);
    expect(String(check.message)).toContain('tenant-scoped client');
    expect(String(check.message)).toContain('raw client');
  });

  it('the poller reads active tenants through the raw client', async () => {
    await expect(activeTenants(rawPrisma, 'Activity')).resolves.toEqual(['tenant-a']);
  });

  it('the poller given the scoped client is refused by name', async () => {
    await expect(activeTenants(prisma as never, 'Activity')).rejects.toThrow(/tenant-scoped client/);
  });
});
