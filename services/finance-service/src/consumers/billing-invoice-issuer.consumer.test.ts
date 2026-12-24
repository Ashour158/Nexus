/**
 * billing invoice.created -> one AR invoice, taxed by finance.
 *
 * In-memory fake of the four tables the handler touches (no database in the unit
 * run). It models the one DB behaviour the handler leans on, the partial unique on
 * (tenantId, externalInvoiceId), so the replay case is a real assertion about the
 * handler and not about a mock that always says yes.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  handleBillingInvoiceCreated,
  isBillingSubscriptionInvoice,
} from './billing-invoice-issuer.consumer.js';

function fake(opts: { subs?: any[]; account?: any; defaultRate?: number | null } = {}) {
  const invoices: any[] = [];
  const outbox: any[] = [];
  const subs = opts.subs ?? [
    { id: 'fsub1', tenantId: 't1', accountId: 'acct1', status: 'ACTIVE', planName: 'Pro', quantity: 3, unitPrice: { toString: () => '100.00' }, currency: 'SAR' },
  ];
  const tx = {
    legalEntity: { findFirst: vi.fn(async () => null) },
    $queryRaw: vi.fn(async () => [{ nextSequence: invoices.length + 2 }]),
    invoice: {
      create: vi.fn(async ({ data }: any) => {
        if (invoices.some((i) => i.tenantId === data.tenantId && i.externalInvoiceId === data.externalInvoiceId)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row = { id: `inv${invoices.length + 1}`, ...data };
        invoices.push(row);
        return row;
      }),
    },
    // OutboxWriter's raw INSERT: values are topic, tenantId, payload JSON, aggregateId, ...
    $executeRaw: vi.fn(async (_s: TemplateStringsArray, ...v: unknown[]) => {
      outbox.push({ topic: v[0], tenantId: v[1], payload: JSON.parse(String(v[2])) });
    }),
  };
  const prisma: any = {
    ...tx,
    invoice: {
      ...tx.invoice,
      findFirst: vi.fn(async ({ where }: any) => invoices.find((i) => i.externalInvoiceId === where.externalInvoiceId) ?? null),
    },
    subscription: {
      findFirst: vi.fn(async ({ where }: any) => subs.find((s) => s.id === where.id && s.accountId === where.accountId) ?? null),
      findMany: vi.fn(async ({ where }: any) => subs.filter((s) => s.accountId === where.accountId && s.status === where.status)),
    },
    account: { findFirst: vi.fn(async () => opts.account ?? { taxZoneId: 'zone-sa', country: 'SA' }) },
    taxZone: { findFirst: vi.fn(async () => null) },
    taxRate: {
      findFirst: vi.fn(async () => (opts.defaultRate == null ? null : { id: 'rate_default', rate: opts.defaultRate })),
    },
    $transaction: vi.fn(async (fn: any) => fn(tx)),
  };
  return { prisma, invoices, outbox };
}
const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const ev = (extra: Record<string, unknown> = {}) => ({
  tenantId: 't1', invoiceId: 'bill1', number: 'B-1', subscriptionId: 'bsub1', customerId: 'acct1',
  amount: '300.00', currency: 'SAR', ...extra,
});

describe('finance issues the AR invoice for a billing period', () => {
  it('recomputes line and tax itself, links the billing invoice, and announces it', async () => {
    const { prisma, invoices, outbox } = fake({ defaultRate: 0.15 });
    const l = log();
    expect(await handleBillingInvoiceCreated(prisma, l, ev({ financeSubscriptionId: 'fsub1' }))).toBe('issued');
    expect(invoices).toHaveLength(1);
    const inv = invoices[0];
    expect(inv.issuedAt).toBeInstanceOf(Date);
    expect(inv.sentAt).toEqual(inv.issuedAt);
    expect(inv.externalInvoiceId).toBe('bill1');
    expect(inv.subtotal).toBe('300.00');
    expect(inv.taxAmount).toBe('45.00');
    expect(inv.total).toBe('345.00');
    expect(inv.lineItems[0]).toMatchObject({ description: 'Pro', quantity: 3, unitPrice: 100, taxPercent: 15, taxAmount: 45, total: 345 });
    expect(outbox).toHaveLength(1);
    expect(outbox[0].topic).toBe('nexus.finance.invoices');
    expect(outbox[0].payload).toMatchObject({ invoiceId: inv.id, billingInvoiceId: 'bill1', total: 345, currency: 'SAR' });
    // billing said 300 (no tax); finance's figure wins and the gap is logged with both.
    expect(l.warn).toHaveBeenCalledWith(expect.objectContaining({ billingTotal: '300.00', financeTotal: 345 }), expect.any(String));
  });

  it('refuses an unrelated country instead of charging a country-less default', async () => {
    const { prisma, invoices } = fake({ account: { country: 'US' }, defaultRate: 0.15 });
    expect(await handleBillingInvoiceCreated(prisma, log(), ev())).toBe('skipped-no-tax-rate');
    expect(invoices).toHaveLength(0);
  });
  it('a replayed event issues nothing new, including when two replicas race past the read', async () => {
    const { prisma, invoices } = fake({ defaultRate: 0.15 });
    expect(await handleBillingInvoiceCreated(prisma, log(), ev())).toBe('issued');
    expect(await handleBillingInvoiceCreated(prisma, log(), ev())).toBe('duplicate');
    prisma.invoice.findFirst.mockResolvedValueOnce(null); // the racer's read saw nothing
    expect(await handleBillingInvoiceCreated(prisma, log(), ev())).toBe('duplicate');
    expect(invoices).toHaveLength(1);
  });

  it('never invents a tax rate: nothing configured means nothing issued', async () => {
    const { prisma, invoices } = fake({ defaultRate: null });
    const l = log();
    expect(await handleBillingInvoiceCreated(prisma, l, ev())).toBe('skipped-no-tax-rate');
    expect(invoices).toHaveLength(0);
    expect(l.error).toHaveBeenCalledWith(expect.objectContaining({ reason: 'no_rate' }), expect.stringContaining('no retry'));
  });

  it('does not guess between several active subscriptions, nor issue with none', async () => {
    const two = [
      { id: 'a', tenantId: 't1', accountId: 'acct1', status: 'ACTIVE', planName: 'A', quantity: 1, unitPrice: { toString: () => '1' }, currency: 'SAR' },
      { id: 'b', tenantId: 't1', accountId: 'acct1', status: 'ACTIVE', planName: 'B', quantity: 1, unitPrice: { toString: () => '2' }, currency: 'SAR' },
    ];
    expect(await handleBillingInvoiceCreated(fake({ subs: two, defaultRate: 0.15 }).prisma, log(), ev())).toBe('skipped-ambiguous-subscription');
    expect(await handleBillingInvoiceCreated(fake({ subs: [], defaultRate: 0.15 }).prisma, log(), ev())).toBe('skipped-no-subscription');
  });

  it('refuses a rate stored as a percent: 15 would be 1500% tax', async () => {
    for (const bad of [15, -0.1, 1.01, Number.NaN]) {
      const { prisma, invoices } = fake({ defaultRate: bad });
      const l = log();
      expect(await handleBillingInvoiceCreated(prisma, l, ev())).toBe('skipped-rate-out-of-range');
      expect(invoices).toHaveLength(0);
      expect(l.error).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'rate_out_of_range', taxRateId: 'rate_default', rate: bad }),
        expect.stringContaining('rate_default')
      );
    }
    // the boundary is inclusive: a 100% rate is a rate
    expect(await handleBillingInvoiceCreated(fake({ defaultRate: 1 }).prisma, log(), ev())).toBe('issued');
  });

  it('an explicit 0 rate issues a zero-rated invoice that says so; no row issues nothing', async () => {
    const zero = fake({ defaultRate: 0 });
    expect(await handleBillingInvoiceCreated(zero.prisma, log(), ev())).toBe('issued');
    const inv = zero.invoices[0];
    expect(inv.taxAmount).toBe('0.00');
    expect(inv.total).toBe('300.00');
    expect(inv.customFields.taxTreatment).toBe('ZERO_RATED');
    expect(inv.lineItems[0]).toMatchObject({ taxCategory: 'ZERO_RATED', vatRate: 0, vatAmount: 0, taxPercent: 0 });

    const absent = fake({ defaultRate: null });
    expect(await handleBillingInvoiceCreated(absent.prisma, log(), ev())).toBe('skipped-no-tax-rate');
    expect(absent.invoices).toHaveLength(0);
  });

  it('a standard-rated line carries the fields the ZATCA route reads', async () => {
    const { prisma, invoices } = fake({ defaultRate: 0.15 });
    await handleBillingInvoiceCreated(prisma, log(), ev());
    expect(invoices[0].lineItems[0]).toMatchObject({ taxCategory: 'STANDARD', vatRate: 0.15, vatAmount: 45 });
    expect(invoices[0].customFields.taxTreatment).toBe('STANDARD');
  });

  it('every refusal carries a stable reason for counting', async () => {
    const l = log();
    await handleBillingInvoiceCreated(fake({ defaultRate: 0.15 }).prisma, l, ev({ currency: 'USD' }));
    expect(l.error).toHaveBeenCalledWith(expect.objectContaining({ reason: 'currency_mismatch' }), expect.any(String));
  });

  it('refuses a currency the two services disagree on', async () => {
    const { prisma, invoices } = fake({ defaultRate: 0.15 });
    expect(await handleBillingInvoiceCreated(prisma, log(), ev({ currency: 'USD' }))).toBe('skipped-currency-mismatch');
    expect(invoices).toHaveLength(0);
  });

  it('only billing subscription invoices are issued for; finance\'s own invoice.created is ignored', () => {
    expect(isBillingSubscriptionInvoice({ source: 'subscription.renewal', customerId: 'a' })).toBe(true);
    expect(isBillingSubscriptionInvoice({ invoiceId: 'x', accountId: 'a', billingInvoiceId: 'b' })).toBe(false);
    expect(isBillingSubscriptionInvoice({ invoiceId: 'x', accountId: 'a', total: 1 })).toBe(false);
  });
});
