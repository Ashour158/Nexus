import { expect, it, vi } from 'vitest';
import { ratesService } from '../rates.service.js';
import { reportFx } from '../report-fx.js';
import { createQueryAnalyticsService } from '../query.analytics.js';

it('refreshes a repaired pair using the tenant base and does not reuse the raw amount', async () => {
  const snapshot = vi.spyOn(ratesService, 'snapshot')
    .mockResolvedValueOnce({ baseCurrency: 'EGP', fetchedAt: Date.now(), toBase: {} })
    .mockResolvedValue({ baseCurrency: 'EGP', fetchedAt: Date.now(), toBase: { EUR: '54.12345' } });
  try {
    const first = await reportFx('tenant');
    expect(first.metadata.baseCurrency).toBe('EGP');
    expect(Object.values(first.params)).not.toContain('EUR');
    expect(first.amount()).toContain(', NULL)');
    const query = vi.fn(async (_params: any) => ({ json: async () => [] }));
    const service = createQueryAnalyticsService({ query } as never);
    const report = await service.runReport('tenant', {
      dataset: 'deals', dimensions: [{ field: 'stage_id' }], measures: [{ field: 'amount', agg: 'sum' }], filters: [],
    });
    expect(report.baseCurrency).toBe('EGP');
    expect(query.mock.calls[0][0].query).not.toContain('/*fx:');
    expect(Object.values(query.mock.calls[0][0].query_params)).toContain('54.1234500000');
    expect(snapshot).toHaveBeenCalledTimes(2);
  } finally { snapshot.mockRestore(); }
});
