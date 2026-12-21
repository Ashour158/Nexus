import { describe, it, expect } from 'vitest';
import { evaluateCreditExposure } from './credit-exposure.js';

const now = new Date('2026-12-17T13:00:00.000Z');
const policy = { creditLimit: '108.60', currency: 'KWD', maxOverdueDays: 10 };
const current = { amount: '0.1', currency: 'KWD' };
const invoice = {
  id: 'i', orderId: 'o', status: 'PARTIAL', total: '100.00', currency: 'KWD',
  paidAmount: '10', pendingChequeAmount: '8.50', withholdingAmount: '1.50',
  dueDate: new Date('2026-12-07T00:00:00Z'),
};
const order = { id: 'o', total: '120.00', currency: 'KWD' };

describe('credit exposure', () => {
  it('reserves only the uninvoiced balance and applies strict day and amount thresholds', () => {
    const snapshot = evaluateCreditExposure(policy, current, [invoice], [order], [], now);
    expect(snapshot).toMatchObject({
      openArBalance: '80', overdueAmount: '80', maxOverdueDaysObserved: 10, pendingOrdersBalance: '20',
      projectedExposure: '108.6', pendingChequeBalance: '8.5', availableCredit: '0', breachReasons: [],
    });
    expect(evaluateCreditExposure(policy, { ...current, amount: '0.101' }, [
      { ...invoice, dueDate: new Date('2026-12-06T23:59:00Z') },
    ], [order], [], now).breachReasons).toEqual(['CREDIT_LIMIT', 'AR_AGING']);
  });

  it('does not release credit against an uncleared deposit or count mirrored receivables twice', () => {
    const request = { ...current, amount: '0.101' };
    for (const externalOpenArBalance of ['0', '88.5']) {
      expect(evaluateCreditExposure({ ...policy, externalOpenArBalance }, request, [invoice], [order], [], now))
        .toMatchObject({ projectedExposure: '108.601', breachReasons: ['CREDIT_LIMIT'] });
    }
  });

  it('replaces only the current milestone and excludes paid amounts without reviving old billing', () => {
    const result = evaluateCreditExposure(policy,
      { ...current, amount: '9.5', orderAmount: '10', orderId: 'o' },
      [{ ...invoice, status: 'PAID' }], [order], [], now);
    expect(result).toMatchObject({ projectedExposure: '19.5', pendingOrdersBalance: '10', openArBalance: '0' });
    expect(evaluateCreditExposure(policy, { ...current, orderId: 'o' }, [], [order], [], now).pendingOrdersBalance).toBe('0');
    expect(evaluateCreditExposure(policy, current, [{ ...invoice, status: 'VOID' }], [order], [], now)
      .pendingOrdersBalance).toBe('120');
  });

  it('converts each ledger using the locked rate, including inverses, and refuses an unknown currency', () => {
    const foreign = { amount: '100', currency: 'SAR' };
    const rates = [{ fromCurrency: 'KWD', toCurrency: 'SAR', rate: '10' }];
    expect(evaluateCreditExposure(policy, foreign, [], [], rates, now))
      .toMatchObject({ requestedAmount: '10', lockedRates: { SAR: '0.1' } });
    expect(() => evaluateCreditExposure(policy, foreign, [], [], [], now)).toThrow(/Missing credit conversion/);
  });

  it('retains third decimals on high-value ledgers and uses ERP as a floor without counting invoices twice', () => {
    const pricing = { ...policy, creditLimit: '999999999999999999.999', externalOpenArBalance: '999999999999999999.998' };
    expect(evaluateCreditExposure(pricing, { ...current, amount: '0.001' }, [invoice], [], [], now))
      .toMatchObject({ projectedExposure: pricing.creditLimit, breachReasons: [] });
    expect(evaluateCreditExposure({ ...policy, overdueAmount: '1', oldestOpenInvoiceDate: new Date('2026-12-01') },
      current, [], [], [], now).breachReasons).toEqual(['AR_AGING']);
    expect(evaluateCreditExposure(policy, current, [{ ...invoice, status: 'DRAFT' }], [], [], now))
      .toMatchObject({ openArBalance: '80', overdueAmount: '0', maxOverdueDaysObserved: 0 });
  });
});
