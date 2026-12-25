import { describe, expect, it, vi } from 'vitest';
import { ratesService } from '../lib/currency.js';
import { createForecastRollupService, normalizeDealEvent } from './forecast-rollup.service.js';

describe('forecast FX recovery', () => {
  it('rechecks deal versions after conflicts, bounds retries and propagates other failures', async () => {
    const upsert = vi.fn().mockRejectedValue({ code: 'P2034' });
    const findFirst = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({sourceVersion: 4, category:'won'});
    const db = {
      $transaction: vi.fn((run: (client: unknown) => Promise<void>) => run({dealForecastState:{findFirst,upsert}})),
    };
    const service = createForecastRollupService(db as never);
    const event = normalizeDealEvent('deal.updated','tenant',{
      id:'d', ownerId:'rep', amount:50, currency:'EUR', version:3, dealVersion:3, status:'OPEN',
    },'2026-12-01T00:00:00Z')!;
    vi.spyOn(ratesService,'convertToBase').mockResolvedValue({
      baseAmount:50, baseCurrency:'EUR', resolved:true, fxAsOf:null,
    });
    try {
      await service.apply(event);
      expect(findFirst).toHaveBeenCalledTimes(2);
      expect(upsert).toHaveBeenCalledTimes(1);
      db.$transaction.mockClear();
      findFirst.mockResolvedValue(null);
      await expect(service.apply(event)).rejects.toMatchObject({code:'P2034'});
      expect(db.$transaction).toHaveBeenCalledTimes(5);
      db.$transaction.mockClear();
      upsert.mockRejectedValue({code:'P2002'});
      await expect(service.apply(event)).rejects.toMatchObject({code:'P2002'});
      expect(db.$transaction).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('excludes pending deals, rejects stale replay and resolves the original contribution once', async () => {
    let row: Record<string, unknown> | undefined;
    const aggregate = vi.fn();
    const update = vi.fn(({ data }) => {
      row = { ...row, ...data };
      return { count: 1 };
    });
    const db = {
      $transaction: (run: (client: unknown) => Promise<void>) => run(db),
      dealForecastState: {
        findFirst: () => row,
        findMany: () => row ? [row] : [],
        upsert: ({ create }: { create: Record<string, unknown> }) => { row = create; },
        updateMany: update,
      },
      forecastAggregate: { upsert: aggregate },
    };
    const rollup = createForecastRollupService(db as never);
    vi.spyOn(ratesService, 'snapshot').mockResolvedValue({} as never);
    const fx = vi.spyOn(ratesService, 'convertToBase').mockResolvedValue({
      baseAmount: 0, baseCurrency: '', resolved: false, fxAsOf: null,
    });
    try {
      const event = normalizeDealEvent('deal.won', 'tenant', {
        id: 'd', ownerId: 'rep', amount: 50, currency: 'EUR', version: 3,
      }, '2026-12-01T00:00:00Z')!;
      await rollup.apply(event);
      expect(row).toMatchObject({ pendingCurrency: 'EUR', pendingAmount: '50' });
      expect(aggregate.mock.calls[0]![0].update).toMatchObject({ closedWonAmount: '0.00', wonDealCount: 0 });
      fx.mockResolvedValue({ baseAmount: 60, baseCurrency: 'USD', resolved: true, fxAsOf: null });
      await rollup.apply({ ...event, sourceVersion: 2 });
      expect(row?.pendingCurrency).toBe('EUR');
      await rollup.repairPending('tenant', event.period);
      await rollup.repairPending('tenant', event.period);
      expect(update).toHaveBeenCalledTimes(1);
      expect(aggregate.mock.lastCall![0].update).toMatchObject({ closedWonAmount: '60.00', wonDealCount: 1 });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
