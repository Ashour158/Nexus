/**
 * The two call sites that must run with no tenant bound get the raw client.
 *
 * The scoped client refuses every query outside a tenant scope (onMissingTenant:
 * 'throw'), and both of these failures are quiet: the health probe answers 503, and the
 * forecast-snapshot sweep catches the throw, warns, and captures nothing while the
 * service reports healthy. This test pins the difference so the wiring cannot drift back.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { checkDatabase, rawClientOf } from '@nexus/service-utils';

const state = vi.hoisted(() => ({
  rows: [{ ok: 1 }] as unknown[],
}));

vi.mock('../../../../node_modules/.prisma/planning-client/index.js', () => ({
  PrismaClient: vi.fn(function () {
    return {
      $queryRaw: vi.fn(async () => state.rows),
      $executeRawUnsafe: vi.fn(async () => 0),
      $on: vi.fn(),
      $transaction: vi.fn(async (arg: unknown) =>
        typeof arg === 'function' ? (arg as (tx: unknown) => Promise<unknown>)({}) : Promise.resolve([])
      ),
    };
  }),
}));

describe('planning prisma clients', () => {
  let getPrisma: () => any;

  beforeAll(async () => {
    vi.stubEnv('PLANNING_DATABASE_URL', 'postgresql://test:test@127.0.0.1:5432/planning_test');
    ({ getPrisma } = await import('../prisma.js'));
  });

  it('the health probe succeeds on the raw client', async () => {
    const check = await checkDatabase(rawClientOf(getPrisma()));
    expect(check.ok).toBe(true);
  });

  it('the same probe on the scoped client fails, which is what the health route would have served', async () => {
    const check = await checkDatabase(getPrisma());
    expect(check.ok).toBe(false);
    expect(String(check.message)).toMatch(/no tenant in scope|tenant-scoped client/);
  });

  it('rawClientOf recovers the client the scope was built on, once', () => {
    expect(rawClientOf(getPrisma())).not.toBe(getPrisma());
    expect(getPrisma()).toBe(getPrisma());
    expect(rawClientOf(getPrisma())).toBe(rawClientOf(getPrisma()));
  });
});
