import { describe, expect, it } from 'vitest';
import { summarizeSales, reportCsv, type SalesRow } from './sales-report';

const row: SalesRow = {
  id: '1', customer: ' =2+2', customerSubtitle: 'Cairo, "East"', ownerId: 'u1', ownerName: 'Salma',
  date: '2026-01-01', status: 'CLOSED WON', currency: 'EGP', dealValue: 0.1,
};

describe('sales report amounts', () => {
  it('keeps currencies apart and omits masked values', () => {
    expect(summarizeSales([row, { ...row, dealValue: 0.2 }, { ...row, currency: 'USD', status: 'IN PROGRESS', probability: 50 },
      { ...row, currency: 'GBP', dealValue: null }])).toMatchObject([
      { currency: 'EGP', won: 0.3, wonCount: 2 }, { currency: 'USD', won: 0, open: 0.1, weighted: 0.05 },
    ]);
  });

  it('quotes embedded commas and quotes, guards formulas and leaves missing amounts blank', () => {
    const csv = reportCsv([{ ...row, dealValue: null }]);
    expect(csv).toContain('"\' =2+2","Cairo, ""East"""');
    expect(csv.endsWith('"EGP",""')).toBe(true);
  });
});
