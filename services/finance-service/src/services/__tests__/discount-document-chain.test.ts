import { afterEach, expect, it, vi } from 'vitest';
import { callInternalService } from '@nexus/service-utils';
import { Prisma, type Quote } from '../../../../../node_modules/.prisma/finance-client/index.js';
import { allocateSchedule, milestoneTotals, Money, precision } from '../../lib/settlement-engine.js';
import { renderInvoicePdf, renderQuotePdf } from '../../lib/pdf/from-records.js';
import { createDiscountRequestsService } from '../discount-requests.service.js';
import { createInvoicesService } from '../invoices.service.js';
import { repriceDiscount } from '../quote-pricing.js';

vi.mock('@nexus/service-utils', async load => ({
  ...await load<typeof import('@nexus/service-utils')>(),
  callInternalService: vi.fn(async () => ({ data: { id: 'review' } })),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const request = {
  quoteId: 'q', quoteRevisionId: 'revision', requestedDiscountPercent: 10, reasonCode: 'COMPETITIVE_MATCH',
  businessImpact: 'Win the bid', winningProbabilityIfApproved: 75, reasonNotes: 'Competing bid', customFields: {},
} as const;

it.each([
  ['USD', '303.03', '30.30', '272.73', '27.27', '300.00'],
  ['USD', '303.05', '30.31', '272.74', '27.27', '300.01'],
  ['JPY', '305', '31', '274', '27', '301'],
  ['KWD', '303.005', '30.301', '272.704', '27.270', '299.974'],
])('reconciles %s %s across review, approval pricing, schedule, invoice and PDFs',
  async (currency, subtotal, discount, net, tax, total) => {
    vi.stubEnv('NEXUS_FINANCE_LEDGER_CURRENCIES', 'JPY');
    const quantity = subtotal === '303.03' ? 3 : 1;
    const draft = {
      id: 'q', tenantId: 't', status: 'DRAFT', currency, quoteNumber: 'Q-1', version: 1,
      subtotal: new Prisma.Decimal(subtotal), discountAmount: new Prisma.Decimal(0),
      lineItems: [{ description: 'Part', quantity, listPrice: quantity === 3 ? 101.01 : subtotal, taxPercent: 10 }],
    } as unknown as Quote;

    const tx = {
      quote: { findFirst: async () => draft, update: vi.fn() },
      quoteRevision: { findFirst: async () => ({ id: 'revision' }) },
      discountRequest: {
        findFirst: async () => null,
        create: vi.fn(async ({data}) => ({ ...data, id: 'drq' })),
        update: vi.fn(async ({data}) => ({ ...data, id: 'drq' })),
      },
      product: { findMany: async () => [] },
      quoteApprovalTier: { findMany: async () => [] }, approvalMatrixRule: { findMany: async () => [] },
      marginRule: { findMany: async () => [] },
    };
    const db = { ...tx, $transaction: (run: (client: typeof tx) => unknown) => run(tx) };
    const producer = { publish: async () => undefined } as never;
    await createDiscountRequestsService(db as never, producer).createDiscountRequest('t', request, 'rep');
    const amount = tx.discountRequest.create.mock.calls[0]![0].data.requestedDiscountAmount;
    expect(amount.toFixed(precision(currency))).toBe(discount);
    expect(callInternalService).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.objectContaining({ data: expect.objectContaining({
        currency, subtotal, discountAmount: discount, amountExact: net, taxAmount: tax, total,
        reviewLines: [expect.objectContaining({ total: String(Number(net)) })],
      }) }),
    }));
    expect(tx.quote.update.mock.calls[0]![0].data).not.toHaveProperty('total');

    const priced = await repriceDiscount(db as never, 't', draft, amount.toString());
    expect(priced).toMatchObject({ discountAmount: discount, taxAmount: tax, total });
    const document = { ...priced, subtotal, currency, quoteNumber: 'Q-1', status: 'APPROVED' };
    const installments = allocateSchedule({ milestones: [
      { label: 'Deposit', trigger: 'ON_ACCEPTANCE', percentage: '50' },
      { label: 'Delivery', trigger: 'ON_DELIVERY', percentage: '50' },
    ] }, priced.total, currency);
    const [first, last] = installments.map(row => new Money(row.amount));
    const parts = [milestoneTotals(document, new Money(0), first!), milestoneTotals(document, first!, last!)];
    for (const key of ['subtotal', 'discountAmount', 'taxAmount', 'total'] as const) {
      expect(new Money(parts[0]![key]).plus(parts[1]![key]).toFixed(precision(currency))).toBe(document[key]);
    }

    // The alternative one-invoice order path must preserve the approved totals.
    const order = { ...document, id: 'order', quoteId: draft.id, accountId: 'buyer', status: 'CONFIRMED' };
    const billing = {
      salesOrder: { findFirst: async () => order }, quote: { findFirst: async () => null },
      paymentSchedule: { findFirst: async () => null }, withholdingTaxRule: { findMany: async () => [] },
      accountCreditProfile: { findFirst: async () => null },
      invoice: { findFirst: async () => null, create: vi.fn(async ({data}) => ({ ...data, id: 'invoice', createdAt: new Date() })) },
      $queryRaw: async () => [{ nextSequence: 2 }], $executeRaw: async () => 1,
    };
    const invoices = createInvoicesService({ ...billing,
      $transaction: (run: (client: typeof billing) => unknown) => run(billing),
    } as never, producer);
    const invoice = await invoices.createInvoiceFromOrder('t', order.id);
    expect(invoice).toMatchObject({ subtotal, discountAmount: discount, taxAmount: tax, total });
    const parties = { seller: { name: 'Seller' }, buyer: { name: 'Buyer' } };
    for (const pdf of [renderQuotePdf(document, parties), renderInvoicePdf(billing.invoice.create.mock.calls[0]![0].data, parties)]) {
      for (const value of [discount, net, tax, total]) expect(pdf.toString('latin1')).toContain(currency + ' ' + value);
    }
  });

it('rejects a rate increase that leaves the payable amount unchanged', async () => {
  const db = {
    quote: { findFirst: async () => ({
      id: 'q', status: 'DRAFT', currency: 'USD', subtotal: new Prisma.Decimal('303.03'), discountAmount: new Prisma.Decimal('30.30'),
    }) },
    quoteRevision: { findFirst: async () => ({ id: 'revision' }) },
  };
  await expect(createDiscountRequestsService(db as never, {} as never).createDiscountRequest('t', request, 'rep'))
    .rejects.toThrow('greater than the current quote discount');
  expect(callInternalService).not.toHaveBeenCalled();
});
