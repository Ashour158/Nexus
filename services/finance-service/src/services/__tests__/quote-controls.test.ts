import { describe, expect, it, vi } from 'vitest';
import { evaluateQuotePricing, createQuotesService } from '../quotes.service.js';
import { verifyQuoteRelease } from '../quote-release.js';
import { deliveredPackage } from '../quote-package.js';
import { orderLines } from '../../use-cases/commercial-records.use-case.js';

const db = {
  paymentSchedule: { findFirst: vi.fn(async () => null) },
  quoteApprovalTier: { findMany: async () => [{ id: 'tier', name: 'Amount', level: 1, minAmount: 100, approverRole: 'manager' }] },
  approvalMatrixRule: { findMany: async () => [{ id: 'matrix', name: 'Large order', level: 1, isActive: true,
    condition: { amountGt: 100 }, approverChain: ['director'], approverRole: null }] },
};
const pricing = (amount: number) => ({
  items: [{ productId: 'sku', quantity: 1, listPrice: amount, unitPrice: amount }],
  approvalRequired: false, approvalReasons: [],
});

describe('quote approval preview and release', () => {
  it.each([[99.99, []], [100, ['manager']], [100.01, ['manager', 'director']]] as const)(
    'uses gross totals and all policy tiers for %s', async (amount, roles) => {
      const result = await evaluateQuotePricing(db as never, 'tenant', 'USD', pricing(amount) as never, []);
      expect(result.approvalRequired).toBe(roles.length > 0);
      expect(result.requiredApprovalLevel).toBe(roles.length);
      expect(result.policy.requiredApprovers).toEqual(roles);
      expect(result.approvalReasons).toHaveLength(roles.length);
      const quote = { ...result.totals, currency: 'USD', pricingBreakdown: result.policy, approvalRequired: false };
      const release = () => verifyQuoteRelease(db as never, 'tenant', quote as never, new Date());
      if (roles.length) await expect(release()).rejects.toThrow(/independent/);
      else {
        await release();
        quote.total = 101;
        await expect(release()).rejects.toThrow(/changed/);
      }
    });

  it('binds premium and zero overrides to the exact calculated line, including repeat SKUs', async () => {
    const items = [120, 0].map(manualOverridePrice => ({ productId: 'sku', quantity: 1, manualOverridePrice }));
    const priced = { ...pricing(100), items: [...pricing(100).items, ...pricing(0).items] };
    const result = await evaluateQuotePricing(db as never, 'tenant', 'USD', priced as never, items);
    expect(result.discrepancies).toEqual([expect.objectContaining({ index: 0, requested: 120, calculated: 100 })]);
    const changed = { ...priced, items: [...pricing(98).items, ...pricing(0).items] };
    const service = createQuotesService(db as never, {} as never);
    await expect(service.createQuote('tenant', { currency: 'USD', items, customFields: { priceReview: result.priceReview } } as never,
      changed as never)).rejects.toThrow(/acknowledge/);
    expect(orderLines(items)).toMatchObject([{ id: 'order-line-0' }, { id: 'order-line-1' }]);
  });

  it('refuses a prior revision or altered document before recording a signature', async () => {
    const findFirst = vi.fn(async () => ({ id: 'doc', contentBase64: 'dGFtcGVyZWQ=', checksum: 'old',
      renderData: { contactId: 'buyer', quoteVersion: 1, currency: 'USD', amount: '100.00', checksum: 'old' } }));
    const quote = { version: 3, status: 'SENT', contactId: 'buyer', total: 100, currency: 'USD',
      customFields: { deliveryPackage: { documentId: 'doc', quoteVersion: 1 } } };
    const read = () => deliveredPackage({ quoteDocument: { findFirst } } as never, 'tenant', quote as never);
    await expect(read()).rejects.toThrow(/superseded/);
    expect(findFirst).not.toHaveBeenCalled();
    quote.version = 2;
    await expect(read()).rejects.toThrow(/Render/);
  });
});

it('requires matching tenant schedule currency, total and milestone sum before release', async () => {
  const result = await evaluateQuotePricing(db as never, 'tenant', 'USD', pricing(90) as never, []);
  const quote = { ...result.totals, id: 'q', currency: 'USD', pricingBreakdown: result.policy, approvalRequired: false };
  const schedule = { currency: 'USD', total: '90.000', milestones: [{ amount: '20' }, { amount: '70' }] };
  const findFirst = vi.fn().mockResolvedValue(schedule);
  const release = () => verifyQuoteRelease({ ...db, paymentSchedule: { findFirst } } as never, 'tenant', quote as never, new Date());
  await release();
  expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: 'tenant', quoteId: 'q' } }));
  for (const stale of [{ currency: 'EUR' }, { total: '80' }, { milestones: [{ amount: '89.99' }] }]) {
    findFirst.mockResolvedValueOnce({ ...schedule, ...stale });
    await expect(release()).rejects.toThrow(/Payment schedule/);
  }
});
