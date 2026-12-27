import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { entrySchema, summarizeEntries } from './service-ledger.js';

it('accepts only supported currency precision, positive amounts and explicit source evidence', () => {
  const row = { requestId: randomUUID(), currency: 'OMR', amount: '0.001', category: 'PARTS', sourceLine: ' gl-21:1 ' };
  expect(entrySchema.parse(row)).toMatchObject({ sourceLine: 'GL-21:1' });
  for (const changes of [{ amount: '0' }, { amount: 1 }, { currency: 'USD' }, { currency: 'JPY' }, { amount: '1e3' },
    { amount: '0.0000' }, { currency: 'ZZZ' }, { sourceLine: '' }, { reversalOfId: 'fake' }, { category: 'ESTIMATE' },
    { tenantId: 'foreign' }, { actorId: 'foreign' }]) {
    expect(entrySchema.safeParse({ ...row, ...changes }).success).toBe(false);
  }
});

it('keeps currencies separate, preserves precision and withholds contribution if evidence is missing', () => {
  expect(summarizeEntries([
    { category: 'PARTS', currency: 'JPY', amount: '125.000', sign: 1 },
    { category: 'REVENUE', currency: 'KWD', amount: '9999999999999999.125', sign: 1 },
    { category: 'LABOR', currency: 'KWD', amount: '9999999999999999.127', sign: 1 },
    { category: 'LABOR', currency: 'KWD', amount: '0.001', sign: -1 },
    { category: 'REVENUE', currency: 'USD', amount: '2.000', sign: 1 },
  ])).toEqual([
    { currency: 'JPY', costs: '125', revenue: '0', contribution: null },
    { currency: 'KWD', costs: '9999999999999999.126', revenue: '9999999999999999.125', contribution: '-0.001' },
    { currency: 'USD', costs: '0.00', revenue: '2.00', contribution: null },
  ]);
});
