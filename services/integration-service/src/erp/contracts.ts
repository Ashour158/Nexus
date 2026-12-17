import { z } from 'zod';
import { Prisma } from '../../../../node_modules/.prisma/integration-client/index.js';

export const Decimal = Prisma.Decimal;
const id = z.string().trim().min(1).max(200);
const amount = z.string().regex(/^\d{1,15}(?:\.\d{1,8})?$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const numericId = z.number().int().positive();
export const destination = z.object({
  tenantId: id, legalEntityId: id, currency,
  agingSource: z.boolean().default(true),
  provider: z.enum(['odoo', 'daftra']),
  origin: z.string().url().refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  }, 'Use an HTTPS origin without path or credentials'),
  apiKey: z.string().min(1), bearerToken: z.string().min(1).optional(),
  settledStatus: z.number().int().optional(),
  methods: z.record(z.string(), z.enum(['BANK_TRANSFER', 'CHEQUE'])).default({}), database: id.optional(), uid: numericId.optional(),
  companyId: numericId.optional(), currencyId: numericId.optional(),
  taxIds: z.record(z.string(), numericId).default({}),
  // Provider tax id for withholding, configured as a negative rate.
  withholdingTaxIds: z.record(z.string(), numericId).default({}),
  paymentTermIds: z.record(z.string(), numericId).default({}),
});
export type Destination = z.infer<typeof destination>;
export const customer = z.object({
  accountId: id, name: id, email: id.nullish(), address: id.nullish(),
  taxId: id.nullish(), creditDays: z.number().int().nonnegative().optional(),
});
export const document = z.object({
  invoiceNumber: id, invoiceId: id, accountId: id, currency,
  clearanceUuid: id, issuedAt: z.string().datetime({ offset: true }),
  dueAt: z.string().datetime({ offset: true }).optional(),
  withholdingTaxAmount: amount.default('0'),
  pdfBase64: z.string().regex(/^[\w+/]+=*$/).max(10_000_000).optional(),
  lines: z.array(z.object({
    description: id, quantity: amount.refine(s => new Decimal(s).gt(0)),
    unitPrice: amount, taxRate: amount, discountAmount: amount.default('0'),
  })).min(1),
});
export const credit = z.object({
  creditNoteId: id, number: id, invoiceNumber: id, invoiceId: id, customerId: id,
  financeInvoiceId: id.nullish(), issuedAt: z.string().datetime().optional(),
  amount: amount.refine(s => new Decimal(s).gt(0)), currency, reason: id.nullish(),
});
export type Customer = z.infer<typeof customer>;
export type Invoice = z.infer<typeof document>;
export type Receipt = { externalId: string; invoiceId: string; currency: string; amount: string; paidAt: string; method: 'BANK_TRANSFER' | 'CHEQUE' };
export type OpenItem = { amount: string; currency: string; issued: string; due: string };
export type Aging = { externalOpenArBalance: string; overdueAmount: string; oldestOpenInvoiceDate: string | null };
export interface ErpAdapter {
  pushCustomer(record: Customer, key: string): Promise<string>;
  pushInvoice(record: Invoice, customerId: string, key: string): Promise<string>;
  pushCreditNote(record: Invoice, customerId: string, key: string, sourceId: string): Promise<string>;
  pullPayments(invoice: Invoice, externalId: string): Promise<Receipt[]>;
  pullAging(customerId: string): Promise<OpenItem[]>;
}
export class MappingError extends Error {}

export function assertMapping(value: unknown, message: string): asserts value {
  if (!value) throw new MappingError(message);
}

export function calculateAging(items: OpenItem[], denomination: string, asOf: string): Aging {
  let total = new Decimal(0), overdue = new Decimal(0), oldest: string | null = null;
  for (const item of items) {
    const value = new Decimal(amount.parse(item.amount));
    if (value.isZero()) continue;
    assertMapping(item.currency === denomination, 'AR currency mismatch');
    z.string().date().parse(item.issued);
    z.string().date().parse(item.due);
    total = total.plus(value);
    if (item.due < asOf.slice(0, 10)) overdue = overdue.plus(value);
    if (!oldest || item.issued < oldest) oldest = item.issued;
  }
  return { externalOpenArBalance: total.toFixed(), oldestOpenInvoiceDate: oldest, overdueAmount: overdue.toFixed() };
}

export function discountPercent(line: Invoice['lines'][number]) {
  const gross = new Decimal(line.quantity).times(line.unitPrice);
  const discount = new Decimal(line.discountAmount);
  assertMapping(discount.lte(gross), 'Discount exceeds gross line amount');
  return discount.isZero() ? '0' : discount.times(100).div(gross).toFixed();
}

export function taxes(config: Destination, record: Invoice) {
  const base = record.lines.reduce((sum, item) => sum.plus(new Decimal(item.quantity).times(item.unitPrice).minus(item.discountAmount)), new Decimal(0));
  const withheld = new Decimal(record.withholdingTaxAmount);
  const withholdingRate = Object.keys(config.withholdingTaxIds).find(rate =>
    base.times(rate).div(100).toDecimalPlaces(2).eq(withheld));
  assertMapping(withheld.isZero() || withholdingRate, 'Map the withholding tax rate first');
  return record.lines.map(item => {
    const rate = new Decimal(item.taxRate);
    const tax = config.taxIds[rate.toFixed()];
    assertMapping(rate.isZero() || tax, 'Map the VAT rate first');
    return [tax, withheld.gt(0) && withholdingRate ? config.withholdingTaxIds[withholdingRate] : undefined];
  });
}

export async function request(fetcher: typeof fetch, url: string, init: RequestInit): Promise<unknown> {
  const res = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!res.ok) {
    if (res.status < 500 && ![408, 429].includes(res.status)) throw new MappingError('ERP HTTP ' + res.status);
    throw new Error('Transient ERP HTTP ' + res.status);
  }
  return res.json();
}
