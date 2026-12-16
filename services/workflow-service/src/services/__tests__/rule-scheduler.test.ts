import { describe, expect, it, vi } from 'vitest';
import { runScheduleTick, type ScheduleTickDeps } from '../rule-scheduler.js';

/**
 * In-memory stand-in for the two Prisma models the scheduler touches. Only the
 * filter shapes the scheduler actually uses are implemented, so the test proves
 * the scheduler's own logic rather than a general query engine.
 */
function makePrisma(rules: Array<Record<string, any>>) {
  const rows = rules.map((r) => ({ nextRunAt: null, isActive: true, triggerType: 'schedule', ...r }));

  function matches(row: Record<string, any>, where: Record<string, any>): boolean {
    if (where.tenantId !== undefined && row.tenantId !== where.tenantId) return false;
    if (where.id !== undefined && row.id !== where.id) return false;
    if (where.triggerType !== undefined && row.triggerType !== where.triggerType) return false;
    if (where.isActive !== undefined && row.isActive !== where.isActive) return false;
    if ('nextRunAt' in where) {
      const cond = where.nextRunAt;
      if (cond === null) {
        if (row.nextRunAt !== null) return false;
      } else if (cond && typeof cond === 'object' && 'lte' in cond) {
        if (!row.nextRunAt || row.nextRunAt.getTime() > (cond.lte as Date).getTime()) return false;
      } else if (row.nextRunAt?.getTime() !== (cond as Date)?.getTime()) {
        return false;
      }
    }
    return true;
  }

  return {
    rows,
    automationRule: {
      // Real Prisma returns detached rows; return copies so a claim cannot mutate
      // the object the scheduler is holding.
      findMany: vi.fn(async ({ where }: any) => rows.filter((r) => matches(r, where ?? {})).map((r) => ({ ...r }))),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const row of rows) {
          if (!matches(row, where)) continue;
          Object.assign(row, data);
          count++;
        }
        return { count };
      }),
    },
  };
}

function deps(prisma: ReturnType<typeof makePrisma>, now: Date, rules?: Partial<ScheduleTickDeps['rules']>): ScheduleTickDeps {
  return {
    prisma: prisma as never,
    now,
    rules: { runScheduledFiring: vi.fn(async () => ({ fired: true, status: 'SUCCESS' })), ...rules },
    logger: { warn: vi.fn(), info: vi.fn() },
  };
}

const NOW = new Date('2026-12-10T06:30:00Z');
const scheduleConfig = { schedule: { cron: '0 9 * * *', timezone: 'Africa/Cairo' } };

describe('runScheduleTick', () => {
  it('arms a schedule rule that has no next run yet, without firing it', async () => {
    const prisma = makePrisma([{ id: 'r1', tenantId: 't1', triggerConfig: scheduleConfig }]);
    const d = deps(prisma, NOW);

    const result = await runScheduleTick(d);

    expect(result.seeded).toBe(1);
    expect(result.fired).toBe(0);
    expect((prisma.rows[0].nextRunAt as Date | null)?.toISOString()).toBe('2026-12-10T07:00:00.000Z'); // 09:00 Cairo
    expect(d.rules.runScheduledFiring).not.toHaveBeenCalled();
  });

  it('fires a due rule exactly once and advances the schedule', async () => {
    const prisma = makePrisma([
      { id: 'r1', tenantId: 't1', triggerConfig: scheduleConfig, nextRunAt: new Date('2026-12-10T06:00:00Z') },
    ]);
    const d = deps(prisma, NOW);

    const first = await runScheduleTick(d);
    expect(first.fired).toBe(1);
    expect(d.rules.runScheduledFiring).toHaveBeenCalledWith('t1', 'r1', new Date('2026-12-10T06:00:00Z'));
    expect((prisma.rows[0].nextRunAt as Date | null)?.toISOString()).toBe('2026-12-10T07:00:00.000Z');

    // A second tick at the same instant must not fire the same occurrence again.
    const second = await runScheduleTick(d);
    expect(second.fired).toBe(0);
    expect(d.rules.runScheduledFiring).toHaveBeenCalledTimes(1);
  });

  it('does not fire a rule that is not due yet', async () => {
    const prisma = makePrisma([
      { id: 'r1', tenantId: 't1', triggerConfig: scheduleConfig, nextRunAt: new Date('2026-12-10T07:00:00Z') },
    ]);
    const d = deps(prisma, NOW);
    const result = await runScheduleTick(d);
    expect(result.fired).toBe(0);
    expect(d.rules.runScheduledFiring).not.toHaveBeenCalled();
  });

  it('skips an unusable schedule without arming or firing it', async () => {
    const prisma = makePrisma([
      { id: 'bad', tenantId: 't1', triggerConfig: { schedule: { cron: '0 25 * * *' } } },
    ]);
    const d = deps(prisma, NOW);
    const result = await runScheduleTick(d);
    expect(result.seeded).toBe(0);
    expect(prisma.rows[0].nextRunAt).toBeNull();
    expect(d.logger?.warn).toHaveBeenCalled();
  });

  it('keeps going when one rule throws', async () => {
    const prisma = makePrisma([
      { id: 'boom', tenantId: 't1', triggerConfig: scheduleConfig, nextRunAt: new Date('2026-12-10T06:00:00Z') },
      { id: 'fine', tenantId: 't1', triggerConfig: scheduleConfig, nextRunAt: new Date('2026-12-10T06:05:00Z') },
    ]);
    const runScheduledFiring = vi
      .fn()
      .mockRejectedValueOnce(new Error('kaboom'))
      .mockResolvedValueOnce({ fired: true, status: 'SUCCESS' });
    const d = deps(prisma, NOW, { runScheduledFiring });

    const result = await runScheduleTick(d);
    expect(result.failed).toBe(1);
    expect(result.fired).toBe(1);
    expect(d.logger?.warn).toHaveBeenCalled();
  });

  it('counts a firing the engine declined as skipped, not fired', async () => {
    const prisma = makePrisma([
      { id: 'r1', tenantId: 't1', triggerConfig: scheduleConfig, nextRunAt: new Date('2026-12-10T06:00:00Z') },
    ]);
    const d = deps(prisma, NOW, {
      runScheduledFiring: vi.fn(async () => ({ fired: false, reason: 'already_ran' })),
    });
    const result = await runScheduleTick(d);
    expect(result.fired).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it('ignores rules that are paused', async () => {
    const prisma = makePrisma([
      { id: 'r1', tenantId: 't1', isActive: false, triggerConfig: scheduleConfig, nextRunAt: new Date('2026-12-10T06:00:00Z') },
    ]);
    const d = deps(prisma, NOW);
    const result = await runScheduleTick(d);
    expect(result.fired).toBe(0);
    expect(result.seeded).toBe(0);
  });
});

/**
 * The poller has no request context, so it walks tenants and passes one to each pass.
 * This is the assertion that would fail if that walk were dropped: the second tenant's
 * rule would be loaded and fired by the first tenant's pass.
 */
describe('runScheduleTick bound to one tenant', () => {
  it('only loads and fires the rules of the tenant it was given', async () => {
    const prisma = makePrisma([
      { id: 'rule-a', tenantId: 'tenant-a', triggerConfig: scheduleConfig, nextRunAt: new Date('2026-12-10T06:00:00Z') },
      { id: 'rule-b', tenantId: 'tenant-b', triggerConfig: scheduleConfig, nextRunAt: new Date('2026-12-10T06:00:00Z') },
    ]);
    const d = { ...deps(prisma, NOW), tenantId: 'tenant-a' };

    const result = await runScheduleTick(d);

    expect(result.fired).toBe(1);
    expect(d.rules.runScheduledFiring).toHaveBeenCalledWith('tenant-a', 'rule-a', expect.any(Date));
    // The other tenant's rule is untouched: not fired, nextRunAt not advanced.
    expect((prisma.rows as Array<Record<string, any>>).find((r) => r.id === 'rule-b')!.nextRunAt).toEqual(
      new Date('2026-12-10T06:00:00Z')
    );
  });
});
