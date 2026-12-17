import { describe, expect, it } from 'vitest';
import type { Invoice } from '../../../../../node_modules/.prisma/finance-client/index.js';
import { allocateWithholding, balances, calculateWithholding, selectRule } from '../withholding.service.js';
import { validateTender, validateTransition } from '../settlement.service.js';

describe('settlement policy', () => {
  it('uses matching legal entity and tax classification before the tenant fallback, never an unrelated rule', () => {
    const rules = [
      { id: 'base', ratePercent: 1 },
      { id: 'local', legalEntityId: 'eg', taxClassification: 'corporate', ratePercent: 3 },
      { id: 'other', legalEntityId: 'sa', ratePercent: 5 },
    ];
    expect(selectRule(rules, { legalEntityId: 'eg', taxClassification: 'corporate' })?.id).toBe('local');
    expect(selectRule(rules, { legalEntityId: 'ae' })?.id).toBe('base');
    expect(() => selectRule([rules[1], { ...rules[1], id: 'duplicate' }],
      { legalEntityId: 'eg', taxClassification: 'corporate' })).toThrow(/Ambiguous/);
  });

  it('rounds half cents once and preserves gross and VAT', async () => {
    const db = { withholdingTaxRule: { findMany: async () => [{ id: 'rate', ratePercent: '2.5000' }] } };
    const wht = await calculateWithholding(db as never, 'qa', {}, '11.20', '1.00');
    expect(wht.withholdingAmount.toFixed(2)).toBe('0.26');
    const lines = allocateWithholding([
      { unitPrice: '3.40', quantity: 1 }, { unitPrice: '3.40', quantity: 1 }, { unitPrice: '3.40', quantity: 1 },
    ], wht.withholdingAmount, wht.ratePercent) as { whtAmount: string; whtRate: string }[];
    expect(lines[0].whtRate).toBe('0.02500000');
    expect(lines.map(line => line.whtAmount)).toEqual(['0.09', '0.08', '0.09']);
    expect(balances({ total: '11.63', taxAmount: '1.43', ...wht, paidAmount: '3.05', pendingChequeAmount: '1.02' }))
      .toEqual({ grossTotal: '11.63', vatAmount: '1.43', withholdingAmount: '0.26',
        netPayableAmount: '11.37', pendingChequeAmount: '1.02', outstandingAmount: '7.30' });
  });

  it('rejects draft, wrong currency, sub-cent and excess amounts after reservations', () => {
    const invoice = { total: '100', status: 'SENT', withholdingAmount: '3', currency: 'EGP', pendingChequeAmount: '44' } as unknown as Invoice;
    expect(() => validateTender(invoice, { amount: '53', currency: 'EGP' })).not.toThrow();
    for (const amount of ['53.01', '-1', '0.001', '0']) {
      expect(() => validateTender(invoice, { amount, currency: 'EGP' })).toThrow();
    }
    expect(() => validateTender(invoice, { amount: '1', currency: 'USD' })).toThrow(/currency/);
    expect(() => validateTender({ ...invoice, status: 'DRAFT' }, { amount: '1', currency: 'EGP' })).toThrow(/issued/);
  });

  it('enforces maturity and rejects reversal of a terminal cheque', () => {
    const pdc = { status: 'RECEIVED', maturityDate: new Date('2026-10-01') };
    expect(() => validateTransition(pdc, 'DEPOSITED', new Date('2026-09-30'))).toThrow(/matured/);
    expect(() => validateTransition(pdc, 'DEPOSITED', new Date('2026-10-01'))).not.toThrow();
    expect(() => validateTransition({ ...pdc, status: 'CLEARED' }, 'BOUNCED', new Date())).toThrow();
    expect(() => validateTransition({ ...pdc, status: 'DEPOSITED' }, 'REPLACED', new Date())).not.toThrow();
  });
});
