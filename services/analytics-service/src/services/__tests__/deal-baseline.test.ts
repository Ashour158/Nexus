import { describe, expect, it, vi } from 'vitest';
import { rebuildDealBaseline } from '../deal-baseline.js';

vi.mock('../rates.service.js', () => ({
  ratesService: { getConverter: async () => (amount: number) => ({ baseAmount: amount, baseCurrency: 'USD' }) },
}));

const deal = {
  id: 'a', version: 4, amount: 1200, currency: 'USD', status: 'OPEN',
  ownerId: 'owner', accountId: 'account', stageId: 'stage', pipelineId: 'pipeline',
  stageProbability: 40, forecastCategory: 'PIPELINE', expectedCloseDate: null,
  deletedAt: null, createdAt: '2026-01-01T00:00:00.000Z',
};

describe('CRM baseline validation', () => {
  it('refuses an incomplete page without mutating existing history', async () => {
    const insert = vi.fn();
    const read = async () => ({ success: true, data: [deal], hasMore: true });
    await expect(rebuildDealBaseline({ insert } as never, 'tenant', read)).rejects.toThrow(/cursor/);
    expect(insert).not.toHaveBeenCalled();
  });

  it('fails on a missing close date before inserting any of the pages', async () => {
    const insert = vi.fn();
    const query = vi.fn(async () => ({ json: async () => [] }));
    const read = async (cursor?: string) => cursor
      ? { success: true, data: [{ ...deal, id: 'b', status: 'WON' }], hasMore: false }
      : { success: true, data: [deal], hasMore: true, nextCursor: deal.id };
    await expect(rebuildDealBaseline({ query, insert } as never, 'tenant', read)).rejects.toThrow(/close date/);
    expect(insert).not.toHaveBeenCalled();
  });
});
