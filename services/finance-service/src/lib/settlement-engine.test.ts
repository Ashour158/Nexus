import { describe, expect, it } from 'vitest';
import { checkDocumentCurrency, checkOrderAmounts, allocateSchedule, milestoneTotals, Money, prorate, recurringCharge, scheduleBody, uplift } from './settlement-engine.js';

const milestone = { label: 'Deposit', trigger: 'ON_ACCEPTANCE' as const };
const percents = (...parts: string[]) => ({ milestones: parts.map(percentage => ({ ...milestone, percentage })) });

describe('Recurring charges', () => {
  const start = new Date('2027-01-01'), end = new Date('2028-01-01');
  it('counts multiple billing periods through expiry and rounds only the combined amount', () => {
    const july = new Date('2027-07-01');
    expect(recurringCharge(start, july, end, 1, '100', 'USD').charge).toBe('600.00');
    expect(recurringCharge(start, july, end, 3, '300', 'USD').charge).toBe('600.00');
    expect(recurringCharge(start, new Date('2027-07-16'), end, 1, '100', 'USD').charge).toBe('551.61');
    expect(recurringCharge(new Date('2028-01-31'), new Date('2028-02-29'),
      new Date('2028-03-31'), 1, '100', 'USD').charge).toBe('100.00');
  });
});

describe('Payment schedule arithmetic', () => {
  it('uses exact percentages, cumulative rounding and reconciles every document component', () => {
    const order = { subtotal: '94.11', taxAmount: '7.99', discountAmount: '2.09', total: '100.01', currency: 'EGP' };
    const parts = allocateSchedule(percents('33.3333', '33.3333', '33.3334'), order.total, order.currency);
    expect(parts.map(part => part.amount)).toEqual(['33.34', '33.33', '33.34']);
    let before = new Money(0);
    const documents = parts.map(part => {
      const split = milestoneTotals(order, before, new Money(part.amount));
      before = before.plus(part.amount);
      return split;
    });
    for (const key of ['subtotal', 'taxAmount', 'discountAmount', 'total'] as const) {
      expect(documents.reduce((sum, row) => sum.plus(row[key]), new Money(0)).toFixed(2)).toBe(order[key]);
    }
  });

  it('rejects a short/over schedule, unrepresentable precision and mixed allocation types', () => {
    for (const last of ['49.9999', '50.0001']) {
      expect(() => allocateSchedule(percents('50', last), '10', 'USD')).toThrow('100.00');
    }
    expect(() => allocateSchedule(percents('50', '50'), '1.0101', 'KWD')).toThrow('exactly');
    expect(() => allocateSchedule({ milestones: [{ ...milestone, amount: '2', percentage: '100' }] }, '2', 'USD')).toThrow('either');
    expect(() => allocateSchedule({ milestones: [{ ...milestone, amount: '2' }] }, '3', 'USD')).toThrow('document total');
    expect(() => allocateSchedule(percents('0', '100'), '5', 'USD')).toThrow('positive');
  });

  it('supports fixed amounts, including values above JS safe integer cents and mandatory dates', () => {
    const input = scheduleBody.parse({ milestones: [
      { ...milestone, amount: '90071992547409.91' },
      { label: 'Balance', amount: '0.01', trigger: 'FIXED_DATE', dueAt: '2027-02-10T00:00:00Z' },
    ] });
    expect(allocateSchedule(input, '90071992547409.92', 'USD')[1]?.amount).toBe('0.01');
    expect(() => allocateSchedule({ milestones: [{ ...milestone, trigger: 'FIXED_DATE', amount: '1' }] }, '1', 'USD')).toThrow('due date');
  });
});

describe('Contract amendments', () => {
  it('uses actual UTC days through leap day and rounds only at the invoice boundary', () => {
    const start = new Date('2028-02-01'), end = new Date('2028-03-01');
    expect(prorate(start, new Date('2028-02-15'), end, '100', 'SAR')).toEqual({
      billingPeriodDays: 29, remainingDays: 15, charge: '51.72',
    });
    expect(() => prorate(start, end, end, '100', 'SAR')).toThrow('Effective date');
    expect(() => prorate(start, new Date('2028-01-31'), end, '100', 'SAR')).toThrow('Effective date');
  });

  it('applies an annual rate to the full recurring basis and rejects precision loss', () => {
    expect(uplift('100.10', '5', 'SAR')).toBe('105.11');
    expect(uplift('99999999999999.99', '0', 'EGP')).toBe('99999999999999.99');
    expect(() => uplift('100.10', '5', 'BHD')).toThrow('exactly');
  });
});

it('rejects unsupported ledger scales, fractional cents and inconsistent posted totals', () => {
  expect(() => checkDocumentCurrency('KWD')).not.toThrow();
  expect(() => checkOrderAmounts({currency:'KWD',subtotal:1.123,discountAmount:0,taxAmount:0,total:1.123})).not.toThrow();
  for (const currency of ['BHD', 'OMR', 'JPY', 'KRW', 'ZZZ']) expect(() => checkDocumentCurrency(currency)).toThrow();
  const order = { subtotal: 0.1, taxAmount: 0.2, discountAmount: 0, total: 0.3 };
  expect(() => checkOrderAmounts(order)).not.toThrow();
  expect(() => checkOrderAmounts({ ...order, subtotal: 0.101 })).toThrow('decimal places');
  expect(() => checkOrderAmounts({ ...order, total: 0.31 })).toThrow('Order total');
});
