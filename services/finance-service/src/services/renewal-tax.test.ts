import { renewalDays } from '../lib/renewal-period.js';
import { describe, expect, it, vi } from 'vitest';
import { generateRenewal } from './renewal-quotes.service.js';
import { discountLines } from './quote-pricing.js';
import { issueDetails, recordedIssuer } from '../lib/issuer.js';

describe('Renewal and issuer integrity', () => {
  it.each([['SA', '189.00', '1449.00'], ['US', '0.00', '1260.00']])(
    'carries bill-to country tax through repricing for %s', async (country, taxAmount, total) => {
      const tx = {
        $transaction: (fn: (client: unknown) => Promise<unknown>) => fn(tx),
        $queryRaw: async () => [{ nextSequence: 2 }],
        contract: { findFirst: async () => ({
          id: 'c', endDate: new Date('2027-01-01'), status: 'ACTIVE', renewalNoticeDays: 30, currency: 'USD',
          renewalTermDays: 365, annualUpliftPct: '5', totalValue: '1200', renewalDealId: 'deal', accountId: 'a',
        }) },
        account: { findFirst: async () => ({ country }) },
        subscription: { findMany: async () => [] },
        taxZone: { findFirst: vi.fn(async ({ where }) => where.country.equals === 'SA' ? { rates: [{ rate: '0.15' }] } : null) },
        taxRate: { findFirst: async () => null },
        quoteNumberConfig: { upsert: async () => ({ prefix: 'Q', padding: 5, separator: '-' }) },
        documentSequence: { findUnique: async () => null, upsert: vi.fn() },
        quote: { findFirst: async () => null, findMany: async () => [], create: async ({ data }: { data: object }) => ({ ...data, id: 'q' }) },
        quoteRevision: { create: vi.fn() }, outboxMessage: { create: vi.fn() }, cpqTransitionLedger: { create: vi.fn() },
      };
      const quote = await generateRenewal(tx as never, 't', 'rep', 'c', new Date('2026-12-20'));
      expect(quote).toMatchObject({ total, taxAmount, subtotal: '1260.00' });
      expect(discountLines(quote, '0')).toMatchObject({ total, taxAmount });
      expect(tx.quoteRevision.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ snapshot: expect.objectContaining({ total, taxAmount }) }),
      }));
    });

  it('freezes the issuing name and the business date across entity edits', () => {
    const seller = { id: 'x', legalName: 'First', countryCode: 'EG', taxRegistrationNo: '100' };
    const saved = issueDetails(seller, 'UTC');
    seller.legalName = 'Second';
    const issuer = recordedIssuer(saved);
    expect(issuer.legalName).toBe('First');
    expect(new Intl.DateTimeFormat('en-CA', { timeZone: issuer.timeZone, day: '2-digit' })
      .format(new Date('2026-12-31T23:30:00Z'))).toBe('01');
    expect(recordedIssuer(null).legalName).toBeNull();
  });
});

it('defaults to a full contract period and honors an explicit renewal period', () => {
  const annual = { startDate: '2026-01-01', endDate: '2027-01-01' };
  expect(renewalDays(annual)).toBe(365);
  expect(renewalDays({ ...annual, renewalTermDays: 90 })).toBe(90);
});
