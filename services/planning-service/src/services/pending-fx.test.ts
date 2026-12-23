import { describe, expect, it, vi } from 'vitest';
import { ratesService } from '../lib/currency.js';
import { createForecastRollupService, normalizeDealEvent } from './forecast-rollup.service.js';

describe('forecast FX recovery', () => {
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
