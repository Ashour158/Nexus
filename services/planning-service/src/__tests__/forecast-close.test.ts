import { expect, it, vi } from 'vitest';
import { writablePeriod } from '../lib/forecast-period.js';
import { createForecastsService } from '../services/forecasts.service.js';

it('locks the ending quarter at midnight UTC and rejects relative keys', () => {
  const now = new Date('2027-01-01T00:00:00.000Z');
  expect(writablePeriod('2026-Q4', now)).toBe(false);
  expect(writablePeriod('2027-Q1', now)).toBe(true);
  expect(writablePeriod('this_quarter', now)).toBe(false);
});

it('records independent immutable rep commits with no notes', async () => {
  const create = vi.fn(async ({ data }) => ({ ...data, id: data.ownerId }));
  const service = createForecastsService({
    $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
    $executeRaw: vi.fn(), forecastSubmission: { create }, forecastFreeze: { findFirst: async () => null } } as never, { publish: vi.fn().mockResolvedValue(undefined) } as never);
  for (const owner of ['a', 'b']) {
    const row = await service.submitForecast('tenant', owner, '2099-Q4', {
      commitAmount: '12.34', bestCaseAmount: '23.45', pipelineAmount: '34.56',
    });
    expect(row).toMatchObject({ ownerId: owner, commitAmount: '12.34', bestCaseAmount: '23.45', commentary: null });
  }
  expect(create).toHaveBeenCalledTimes(2);
});
