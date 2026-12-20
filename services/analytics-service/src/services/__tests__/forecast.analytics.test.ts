import { describe, expect, it, vi } from 'vitest';
vi.mock('../rates.service.js', () => ({
  ratesService: { snapshot: async () => ({ baseCurrency: 'USD', fetchedAt: 0, toBase: {} }) },
}));

import { createForecastAnalyticsService } from '../forecast.analytics.js';

describe('forecast percentage & unified calculation contract', () => {
  it('returns winRatePct on the 0-100 scale', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => [{ won: 1, total: 4 }] })
      .mockResolvedValueOnce({ json: async () => [] });
    const service = createForecastAnalyticsService({ query } as never);

    const result = await service.getWeightedPipeline('tenant-1');

    expect(result.winRatePct).toBe(25);
    expect(result.winRate).toBe(25);
    expect(result.forecastByMonth).toEqual([]);
  });

  it('treats explicit 0% probability as $0 weighted revenue instead of falling back to winRate', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => [{ won: 3, total: 4 }] }) // 75% win rate
      .mockResolvedValueOnce({
        json: async () => [
          {
            deal_id: 'deal-zero',
            converted: '100000',
            excluded: 0,
            probability: 0,
            has_explicit_probability: 1,
            owner_id: 'user-1',
            forecast_category: 'PIPELINE',
            expected_close_date: '2027-03-15',
            close_month: '2026-12-01',
          },
        ],
      });
    const service = createForecastAnalyticsService({ query } as never);

    const result = await service.getWeightedPipeline('tenant-1');

    expect(result.winRatePct).toBe(75);
    expect(result.totalPipeline).toBe('100000.00');
    expect(result.weightedPipeline).toBe('0.00');
    expect(result.forecastByMonth).toEqual([
      { month: '2027-03', weighted: '0.00', total: '100000.00' },
    ]);
  });

  it('does not invent a fallback probability when probability is unset (matches crm-service & reporting-service)', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => [{ won: 1, total: 2 }] }) // 50% win rate
      .mockResolvedValueOnce({
        json: async () => [
          {
            deal_id: 'deal-unset',
            converted: '50000',
            excluded: 0,
            probability: 0,
            has_explicit_probability: 0,
            owner_id: 'user-1',
            forecast_category: 'PIPELINE',
            expected_close_date: '2027-04-20',
            close_month: '2026-12-01',
          },
        ],
      });
    const service = createForecastAnalyticsService({ query } as never);

    const result = await service.getWeightedPipeline('tenant-1');

    expect(result.totalPipeline).toBe('50000.00');
    expect(result.weightedPipeline).toBe('0.00');
  });

  it('filters eligibility before totals and groups explicit date clears as Unscheduled', async () => {
    const deal = {
      converted: 5000, probability: 40, status: 'OPEN', forecast_category: 'PIPELINE',
      expected_close_date: '', expected_close_date_set: 1, close_month: '2026-12-01',
    };
    const query = vi.fn()
      .mockResolvedValueOnce({ json: async () => [] })
      .mockResolvedValueOnce({ json: async () => [
        deal,
        { ...deal, status: 'DORMANT' },
        { ...deal, forecast_category: 'OMITTED', excluded: 1 },
        { ...deal, forecast_category: 'CLOSED' },
      ] });
    const result = await createForecastAnalyticsService({ query } as never).getWeightedPipeline('t');
    expect(result).toMatchObject({
      totalPipeline: '5000.00', weightedPipeline: '2000.00', excludedCount: 0,
      forecastByMonth: [{ month: 'Unscheduled', total: '5000.00', weighted: '2000.00' }],
    });
    expect(result.forecastByCategory.find(row => row.category === 'PIPELINE')?.dealCount).toBe(1);
  });

  it('buckets open deals by expected_close_date (YYYY-MM) and falls back to close_month for legacy rows', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => [{ won: 0, total: 0 }] })
      .mockResolvedValueOnce({
        json: async () => [
          {
            deal_id: 'deal-dated',
            converted: '100000',
            excluded: 0,
            probability: 60,
            has_explicit_probability: 1,
            owner_id: 'user-1',
            forecast_category: 'COMMIT',
            expected_close_date: '2027-03-31',
            close_month: '2026-12-01',
          },
          {
            deal_id: 'deal-legacy',
            converted: '20000',
            excluded: 0,
            probability: 50,
            has_explicit_probability: 0,
            owner_id: 'user-2',
            forecast_category: 'BEST_CASE',
            expected_close_date: '',
            close_month: '2026-12-01',
          },
        ],
      });
    const service = createForecastAnalyticsService({ query } as never);

    const result = await service.getWeightedPipeline('tenant-1');

    expect(result.totalPipeline).toBe('120000.00');
    expect(result.weightedPipeline).toBe('70000.00');
    expect(result.forecastByMonth).toEqual([
      { month: '2026-12', weighted: '10000.00', total: '20000.00' },
      { month: '2027-03', weighted: '60000.00', total: '100000.00' },
    ]);
  });
});
