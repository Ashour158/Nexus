import { toDecimal } from '../money.js';
import {
  assertDocumentBalances,
  renderRevenueDocumentPdf,
  type DocumentLine,
  type DocumentParty,
  type DocumentTaxEntry,
  type RevenueDocumentModel,
} from './revenue-document.js';

/**
 * Adapters from stored finance rows to the printable document model.
 *
 * Kept separate from the renderer so a document can be produced for a quote, an
 * invoice, or a hand-built model in a test, and so the mapping (which fields are
 * money, which are already rounded, what a status means to a reader) is visible
 * in one place.
 */

type Json = Record<string, unknown> | unknown[] | null;

export interface QuoteRowLike {
  quoteNumber: string;
  status: string;
  currency: string;
  subtotal: unknown;
  discountAmount?: unknown;
  taxAmount: unknown;
  total: unknown;
  validUntil?: Date | null;
  dueDate?: Date | null;
  paymentTerms?: string | null;
  terms?: string | null;
  notes?: string | null;
  lineItems: Json;
  taxBreakdown?: Json;
  approvalRequired?: boolean;
  approvalStatus?: string | null;
  approvedAt?: Date | null;
  createdAt?: Date | null;
  version?: number;
}

export interface InvoiceRowLike {
  issuedAt?: Date | null;
  invoiceNumber: string;
  status: string;
  currency: string;
  subtotal: unknown;
  discountAmount?: unknown;
  taxAmount: unknown;
  total: unknown;
  creditedAmount?: unknown;
  paidAmount?: unknown;
  withholdingAmount?: unknown;
  dueDate?: Date | null;
  notes?: string | null;
  lineItems: Json;
  createdAt?: Date | null;
}

function asNumber(value: unknown): number {
  if (value === null || value === undefined) return 0;
  return toDecimal(String(value)).toNumber();
}

function asDate(value: Date | null | undefined): string | undefined {
  if (!value) return undefined;
  const iso = value.toISOString().slice(0, 10);
  return iso;
}

function mapLines(raw: Json): DocumentLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .map((entry) => ({
      description: String(entry.description ?? entry.productName ?? entry.name ?? 'Item'),
      sku: entry.sku ? String(entry.sku) : undefined,
      quantity: asNumber(entry.quantity ?? 1),
      unitPrice: asNumber(entry.unitPrice),
      discountPercent: entry.discountPercent === undefined ? undefined : asNumber(entry.discountPercent),
      taxPercent: entry.taxPercent === undefined ? undefined : asNumber(entry.taxPercent),
      taxAmount: entry.taxAmount === undefined ? undefined : asNumber(entry.taxAmount),
      total: asNumber(entry.total),
    }));
}

function mapTaxBreakdown(raw: Json): DocumentTaxEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const entries = raw
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .map((entry) => ({
      name: String(entry.name ?? entry.taxName ?? 'Tax'),
      rate: asNumber(entry.rate ?? entry.taxPercent),
      amount: asNumber(entry.amount ?? entry.taxAmount),
    }));
  return entries.length > 0 ? entries : undefined;
}

/**
 * What a reader must see before the document reaches a customer: a quote that
 * still needs discount approval is not a quotation, it is a proposal awaiting a
 * human. The notice is the printed form of that rule.
 */
function quoteNotice(quote: QuoteRowLike): string | undefined {
  if (quote.approvalRequired && (quote.approvalStatus ?? 'PENDING') !== 'APPROVED') {
    return 'AWAITING INTERNAL APPROVAL - not valid for the customer until a manager approves the pricing.';
  }
  if (quote.status === 'DRAFT' || quote.status === 'PENDING_APPROVAL') {
    return 'DRAFT - not yet issued. This document is for internal review.';
  }
  if (quote.status === 'EXPIRED') return 'EXPIRED - the validity period for this quotation has passed.';
  if (quote.status === 'VOID' || quote.status === 'SUPERSEDED') {
    return 'SUPERSEDED - do not use this document. A newer revision has been issued.';
  }
  return undefined;
}

function invoiceNotice(invoice: InvoiceRowLike): string | undefined {
  if (invoice.status === 'DRAFT') return 'DRAFT - not yet issued to the customer.';
  if (invoice.status === 'VOID') return 'VOID - this invoice has been cancelled. Do not pay.';
  return undefined;
}

export function quoteDocumentModel(
  quote: QuoteRowLike,
  parties: { seller: DocumentParty; buyer: DocumentParty; issuedBy?: string }
): RevenueDocumentModel {
  const model: RevenueDocumentModel = {
    kind: 'QUOTE',
    number: quote.quoteNumber,
    status: quote.status,
    currency: quote.currency,
    issueDate: asDate(quote.createdAt) ?? '',
    dueDate: asDate(quote.dueDate),
    validUntil: asDate(quote.validUntil),
    reference: quote.version && quote.version > 1 ? 'Revision ' + quote.version : undefined,
    seller: parties.seller,
    buyer: parties.buyer,
    lines: mapLines(quote.lineItems),
    subtotal: asNumber(quote.subtotal),
    discountTotal: asNumber(quote.discountAmount),
    taxTotal: asNumber(quote.taxAmount),
    total: asNumber(quote.total),
    taxBreakdown: mapTaxBreakdown(quote.taxBreakdown ?? null),
    notes: quote.notes ?? undefined,
    terms: quote.terms ?? quote.paymentTerms ?? undefined,
    notice: quoteNotice(quote),
    issuedBy: parties.issuedBy,
  };
  assertDocumentBalances(model);
  return model;
}

export function invoiceDocumentModel(
  invoice: InvoiceRowLike,
  parties: { seller: DocumentParty; buyer: DocumentParty; issuedBy?: string }
): RevenueDocumentModel {
  const total = asNumber(invoice.total);
  const withheld = toDecimal(String(invoice.withholdingAmount ?? 0));
  const credited = toDecimal(String(invoice.creditedAmount ?? 0));
  const net = toDecimal(String(invoice.total)).minus(withheld).minus(credited);
  const due = net.minus(String(invoice.paidAmount ?? 0));
  const paid = invoice.paidAmount === null || invoice.paidAmount === undefined
    ? undefined
    : asNumber(invoice.paidAmount);
  const model: RevenueDocumentModel = {
    kind: 'INVOICE',
    number: invoice.invoiceNumber,
    status: invoice.status,
    currency: invoice.currency,
    issueDate: asDate(invoice.issuedAt) ?? '',
    dueDate: asDate(invoice.dueDate),
    seller: parties.seller,
    buyer: parties.buyer,
    lines: mapLines(invoice.lineItems),
    subtotal: asNumber(invoice.subtotal),
    discountTotal: asNumber(invoice.discountAmount),
    taxTotal: asNumber(invoice.taxAmount),
    total,
    creditedAmount: credited.gt(0) ? credited.toNumber() : undefined,
    amountPaid: paid,
    withholdingAmount: withheld.gt(0) ? withheld.toNumber() : undefined,
    amountDue: invoice.status === 'VOID' ? 0 : paid === undefined && withheld.isZero() && credited.isZero() ? undefined
      : due.isNegative() ? 0 : due.toDecimalPlaces(2).toNumber(),
    notes: invoice.notes ?? undefined,
    notice: invoiceNotice(invoice),
    issuedBy: parties.issuedBy,
  };
  assertDocumentBalances(model);
  return model;
}

export function renderQuotePdf(
  quote: QuoteRowLike,
  parties: { seller: DocumentParty; buyer: DocumentParty; issuedBy?: string }
): Buffer {
  return renderRevenueDocumentPdf(quoteDocumentModel(quote, parties));
}

export function renderInvoicePdf(
  invoice: InvoiceRowLike,
  parties: { seller: DocumentParty; buyer: DocumentParty; issuedBy?: string }
): Buffer {
  return renderRevenueDocumentPdf(invoiceDocumentModel(invoice, parties));
}
