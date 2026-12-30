import { describe, expect, it, vi } from 'vitest';
import { Prisma, type Quote } from '../../../../../node_modules/.prisma/finance-client/index.js';
import { assertBoundDecision, discountLines } from '../quote-pricing.js';
import { createQuotesService } from '../quotes.service.js';
import type { FinancePrisma } from '../../prisma.js';

vi.mock('@nexus/service-utils', async load => ({
  ...await load<typeof import('@nexus/service-utils')>(),
  callInternalService: vi.fn(async () => ({ data: { id: 'bound' } })),
}));

const line = { productId: 'p', productName: 'Part', quantity: 1, listPrice: 100, taxPercent: 15 };
const original = {
  tenantId: 't', id: 'q', ownerId: 'rep', status: 'DRAFT', currency: 'USD', version: 1,
  subtotal: new Prisma.Decimal(100), total: new Prisma.Decimal(115), discountAmount: new Prisma.Decimal(0),
  lineItems: [line], customFields: { legalEntityId: 'entity' }, approvalRequired: false,
  requiredApprovalLevel: 0, approvalLevel: 0, exchangeRate: new Prisma.Decimal(2),
} as unknown as Quote;

function db(cost: number) {
  let doc = original;
  const tx = {
    quote: { findFirst: async () => doc, update: async ({ data }: { data: Partial<Quote> }) => {
      doc = { ...doc, ...data, version: data.version ? doc.version + 1 : doc.version };
      return doc;
    } },
    quoteLine: { deleteMany: vi.fn(), createMany: vi.fn() }, quoteRevision: { create: vi.fn() },
    quoteApprovalTier: { findMany: async () => [] }, approvalMatrixRule: { findMany: async () => [] },
    marginRule: { findMany: async () => [{ id: 'm', name: 'Entity floor', legalEntityId: 'entity',
      minMarginPct: 18, approverRole: 'Finance', priority: 1, isActive: true }] },
    product: { findMany: async () => [{ id: 'p', currency: 'USD', cost: new Prisma.Decimal(cost) }] },
    vendorProduct: { findMany: async () => [] },
    $transaction: async (fn: (prisma: unknown) => Promise<unknown>): Promise<unknown> => fn(tx),
  };
  return createQuotesService(tx as unknown as FinancePrisma, {} as never);
}

describe('Quote concessions', () => {
  it('ignores the supplied gross, recalculates line tax and binds the decision to the repriced revision', async () => {
    const quote = await db(10).updateQuote('t', 'q', { discountAmount: 40, subtotal: 1000 });
    expect(quote).toMatchObject({ status: 'PENDING_APPROVAL', total: '69.00', taxAmount: '9.00', baseTotal: '138.00',
      pricingBreakdown: { approvalVersion: 2, approvalRequestId: 'bound', metrics: { discountPct: 40 } } });
    expect(() => assertBoundDecision(quote, 'other', 'mgr')).toThrow('revision');
    expect(() => assertBoundDecision({ ...quote, version: 3 }, 'bound', 'mgr')).toThrow('revision');
    expect(() => assertBoundDecision(quote, 'bound', 'rep')).toThrow('independent');
    expect(() => assertBoundDecision(quote, 'bound', 'mgr')).not.toThrow();
  });
  it('requires entity approval for a below-floor margin even under the discount threshold', async () => {
    const quote = await db(75).updateQuote('t', 'q', { discountAmount: 10 });
    expect(quote).toMatchObject({ status: 'PENDING_APPROVAL', total: '103.50', taxAmount: '13.50',
      pricingBreakdown: { requiredApprovers: ['Finance'] }, lineItems: [expect.objectContaining({ unitPrice: 90, taxAmount: 13.5 })] });
    await expect(db(10).updateQuote('t', 'q', { discountAmount: 10 })).resolves.toMatchObject({ status: 'DRAFT' });
  });
  it('splits residual cents across exempt and taxable lines and rejects invalid discounts', () => {
    const quote = { ...original, lineItems: [{ ...line, listPrice: 50 }, { ...line, listPrice: 50, taxPercent: 0 }] };
    expect(discountLines(quote, '0.01')).toMatchObject({ taxAmount: '7.50', total: '107.49' });
    expect(() => discountLines(quote, '101')).toThrow('gross subtotal');
  });
});
