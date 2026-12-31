import { requireCoveredAdvances, requireSettledAdvances } from '../services/service-advances.js';
import { reconcileManualOrder } from '../lib/manual-order.js';
import { resolveIssuer } from '../lib/issuer.js';
import { deliveredOrder } from '../services/order-remainder.js';
import { packageEvidence, deliveredPackage, verifyRecipient } from '../services/quote-package.js';
import { verifyQuoteRelease } from '../services/quote-release.js';
import { checkBillingCurrency, checkDocumentCurrency, checkOrderAmounts, precision } from '../lib/settlement-engine.js';
import { withCreditGate } from './credit-gate.js';
import { processOrderMilestones } from '../services/payment-schedules.service.js';
import { createHash, randomUUID } from 'node:crypto';
import { toPaginatedResult } from '@nexus/shared-types';
import type { EngineContext } from '@nexus/domain-core';
import { policyFor } from '../services/commercial-policy.js';
import { TOPICS, type NexusProducer } from '@nexus/kafka';
import { BusinessRuleError, NexusError, NotFoundError, ValidationError } from '@nexus/service-utils';
import type {
  CreateDiscountRequestInput,
  CreateQuoteInput,
  DiscountRequestListQuery,
  QuoteListQuery,
  UpdateQuoteInput,
} from '@nexus/validation';
import {
  Prisma,
  type Quote,
  type QuoteTemplate,
  type SalesOrder,
} from '../../../../node_modules/.prisma/finance-client/index.js';
import { advancePeriod } from '../lib/billing-period.js';
import type { FinancePrisma } from '../prisma.js';
import type {
  CpqPricingRequestEx,
  CpqPricingResultEx,
} from '../cpq/pricing-engine.js';
import { buildQuoteDocxBuffer } from '../lib/docx-generator.js';
import { generatePDF } from '../lib/pdf-generator.js';
import type { DiscountRequestsService } from '../services/discount-requests.service.js';
import { currentPolicy, assertBoundDecision, proposedDiscount, repriceDiscount, canSubmitQuote, requestQuoteDecision } from '../services/quote-pricing.js';
import { callInternalService } from '@nexus/service-utils';
import { guardDealAcceptance, replaceQuoteLines } from '../services/quotes.service.js';
import type { QuotesService } from '../services/quotes.service.js';
import { allocateDocumentNumber, type SqlRunner } from '../lib/document-sequence.js';

type PricingEngine = {
  calculate(input: CpqPricingRequestEx): Promise<CpqPricingResultEx>;
};

type DiscountApprovalCheck = (
  prisma: FinancePrisma,
  tenantId: string,
  quoteId: string,
  subtotal: number,
  discountAmount: number,
  requestedById: string,
  reference: string,
  reasonCode?: string
) => Promise<{
  required: boolean;
  requestId?: string;
  actualDiscountPercent: number;
  thresholdPercent: number;
  approverTier?: string;
  /** Set when the approval check could not be completed; the quote stays blocked. */
  blockedReason?: string;
  /** True when the tenant has no approval policy to route this discount to. */
  noPolicyConfigured?: boolean;
}>;

export type CommercialRecordsUseCaseDeps = {
  prisma: FinancePrisma;
  producer: NexusProducer;
  quotes: QuotesService;
  discountRequests: DiscountRequestsService;
  pricingEngine: PricingEngine;
  checkDiscountApproval: DiscountApprovalCheck;
};

type RfqInput = {
  title: string;
  dealId?: string;
  accountId: string;
  contactId?: string;
  currency?: string;
  requiredByDate?: Date;
  lineItems?: Array<Record<string, unknown>>;
  internalNotes?: string;
};

type OrderListQuery = {
  page: number;
  limit: number;
  accountId?: string;
  contactId?: string;
  dealId?: string;
  quoteId?: string;
  status?: 'DRAFT' | 'PENDING_APPROVAL' | 'CONFIRMED' | 'FULFILLING' | 'FULFILLED' | 'CANCELLED' | 'CLOSED';
  fulfillmentStatus?: 'PENDING' | 'PARTIAL' | 'FULFILLED' | 'CANCELLED';
  sortDir: 'asc' | 'desc';
};

type CreateOrderInput = {
  accountId: string;
  contactId?: string;
  dealId?: string;
  quoteId?: string;
  sourceType?: 'MANUAL';
  ownerId: string;
  name: string;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'CONFIRMED' | 'FULFILLING' | 'FULFILLED' | 'CANCELLED' | 'CLOSED';
  currency: string;
  subtotal: number;
  taxAmount: number;
  discountAmount: number;
  total: number;
  orderedAt?: string;
  expectedFulfillmentAt?: string;
  lineItems: Array<Record<string, unknown>>;
  customFields: Record<string, unknown>;
};

type SalesOrderStatus = 'DRAFT' | 'PENDING_APPROVAL' | 'CONFIRMED' | 'FULFILLING' | 'FULFILLED' | 'CANCELLED' | 'CLOSED';

type UpdateOrderInput = {
  name?: string;
  status?: SalesOrderStatus;
  expectedFulfillmentAt?: string | null;
  lineItems?: Array<Record<string, unknown>>;
  subtotal?: number;
  taxAmount?: number;
  discountAmount?: number;
  total?: number;
  customFields?: Record<string, unknown>;
};

// Allowed forward status transitions for an order edited via PATCH. Moving an
// order to CANCELLED is NOT permitted here — that goes through cancelOrder so a
// reason is captured and the terminal-guard is enforced consistently.
const ORDER_FORWARD_TRANSITIONS: Record<SalesOrderStatus, SalesOrderStatus[]> = {
  DRAFT: ['PENDING_APPROVAL', 'CONFIRMED'],
  PENDING_APPROVAL: ['CONFIRMED'],
  CONFIRMED: ['FULFILLING'],
  FULFILLING: ['FULFILLED'],
  FULFILLED: ['CLOSED'],
  CANCELLED: [],
  CLOSED: [],
};

// Once an order is CONFIRMED its lines/amounts are "posted" and immutable — only
// metadata (name / expected date / custom fields) may change; money edits require
// a fresh order. These are the states where line/amount edits are still allowed.
const ORDER_AMOUNT_EDITABLE = new Set<SalesOrderStatus>(['DRAFT', 'PENDING_APPROVAL']);
// Terminal states accept no content edits at all.
const ORDER_TERMINAL = new Set<SalesOrderStatus>(['CANCELLED', 'CLOSED']);

type QuoteTemplateInput = {
  name: string;
  description?: string;
  storageKey?: string;
  version?: number;
  status?: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  contentType?: 'text/html' | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  body?: string;
  contentBase64?: string;
  variables?: Array<Record<string, unknown>>;
  isDefault?: boolean;
  isActive?: boolean;
  language?: 'en' | 'ar';
};

type RenderQuoteDocumentInput = {
  templateId?: string;
  format: 'HTML' | 'PDF' | 'DOCX';
};

type SendSignatureInput = {
  documentId?: string;
  recipientName: string;
  recipientEmail: string;
  expiresAt?: string;
  provider: string;
};

type UpdateSignatureInput = {
  status: 'VIEWED' | 'SIGNED' | 'DECLINED' | 'VOIDED' | 'EXPIRED';
  declinedReason?: string;
};

type CpqEntity = 'rfq' | 'quote' | 'drq' | 'order';

type CpqTransitionCommand = {
  tenantId: string;
  actorId: string;
  entity: CpqEntity;
  entityId: string;
  action: string;
  idempotencyKey?: string;
  payload?: Record<string, unknown>;
};

type CpqTransitionMeta = {
  expectedQuoteVersion?: number;
  approvedQuoteVersion?: number;
  idempotencyKey?: string;
  correlationId?: string;
  source?: string;
  sourceEventId?: string;
  approvalRequestId?: string;
};

type ApprovalTransitionInput = {
  approvalRequestId?: string;
  idempotencyKey?: string;
  correlationId?: string;
  sourceEventId?: string;
  approvedById?: string;
  rejectedById?: string;
  rejectionReason?: string;
};

const RFQ_CONVERTIBLE_STATUSES = new Set(['REVIEWING', 'RESPONDED', 'READY_FOR_QUOTE']);

// Standalone (non-RFQ) builder quotes that don't carry an explicit approval-path
// reference resolve to this default CPQ approval policy instead of hard-failing.
// The web builder may also send `customFields.approvalPolicyId`, but the backend
// must never *require* it.
const DEFAULT_CPQ_APPROVAL_POLICY_ID = 'default-cpq-approval';

function actor(ctx: EngineContext) {
  return ctx.audit.actor;
}

function templateStorageKey(tenantId: string, name: string) {
  return `quote-templates/${tenantId}/${name.toLowerCase().replaceAll(/\s+/g, '-')}`;
}

// Only inert layout tags and public quote fields can reach the document renderer.
// Validate stored templates again so legacy data follows the same policy.
const templateFields = new Set([
  'quoteNumber', 'name', 'currency', 'subtotal', 'discountAmount', 'taxAmount', 'total',
  'expiresAt', 'validUntil', 'version', 'terms', 'paymentTerms', 'notes', 'lineItems',
]);
function assertTemplateContent(value: QuoteTemplateInput) {
  const invalid = (message: string) => new ValidationError(message, {
    fieldErrors: { body: [message] }, formErrors: [],
  });
  if ((value.contentType ?? 'text/html') !== 'text/html' || value.contentBase64 !== undefined) {
    throw invalid('Import Word documents in the template designer before saving the layout.');
  }
  const body = value.body ?? '';
  if (!body.includes('{{quoteNumber}}') || Buffer.byteLength(body) > 128 * 1024) {
    throw invalid('Include {{quoteNumber}} and keep the HTML template under 128 KiB.');
  }
  const text = body.replace(/<\/?(?:h[1-4]|p|div|span|b|i|em|strong|small|table|thead|tbody|tr|th|td|ul|ol|li|hr|br)\s*\/?>/gi, '');
  if (text.includes('<') || body.includes('\0')) {
    throw invalid('Use simple headings, paragraphs, lists and tables without attributes, links or scripts.');
  }
  let count = 0;
  const rest = body.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, key: string) => {
    if (!templateFields.has(key) || ++count > 64) throw invalid('Use up to 64 supported quote fields.');
    return '';
  });
  if (rest.includes('{{') || rest.includes('}}')) throw invalid('Check the template field names and braces.');
}

function normalizeRfqLineItems(lineItems: unknown) {
  return (Array.isArray(lineItems) ? lineItems : [])
    .map((line) => line && typeof line === 'object' && !Array.isArray(line) ? line as Record<string, unknown> : null)
    .filter((line): line is Record<string, unknown> => Boolean(line))
    .map((line) => ({
      productId: String(line.productId ?? ''),
      quantity: Number(line.quantity ?? 1),
    }))
    .filter((line) => line.productId && Number.isInteger(line.quantity) && line.quantity > 0);
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function fieldErrors(errors: Record<string, string[]>) {
  throw new ValidationError('Invalid commercial command', {
    fieldErrors: errors,
    formErrors: [],
  });
}

function normalizedCommercialLines(lineItems: unknown) {
  return (Array.isArray(lineItems) ? lineItems : [])
    .map((line) => line && typeof line === 'object' && !Array.isArray(line) ? line as Record<string, unknown> : null)
    .filter((line): line is Record<string, unknown> => Boolean(line))
    .filter((line) => {
      const productId = String(line.productId ?? line.sku ?? '');
      const quantity = Number(line.quantity ?? 0);
      const price = line.unitPrice ?? line.listPrice ?? line.manualOverridePrice ?? line.competitiveOverridePrice;
      return productId.length > 0 && Number.isFinite(quantity) && quantity > 0 && (price === undefined || Number.isFinite(Number(price)));
    });
}

// ─── Quote-to-cash: recurring subscription detection ────────────────────────
// A quote/order line is "recurring" when its underlying Product is billed
// RECURRING (BillingType.RECURRING) or is of type SUBSCRIPTION. We resolve the
// signal from the Product catalog; if a line already carries a billingType we
// honour it as a fallback so we never depend on data we cannot see.

type RecurringSubscriptionLine = {
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  billingPeriod: string;
};

function recurringPeriodOf(value: unknown): string {
  const raw = String(value ?? '').trim().toUpperCase();
  if (raw === 'MONTHLY' || raw === 'QUARTERLY' || raw === 'ANNUAL' || raw === 'ANNUALLY' || raw === 'YEARLY' || raw === 'WEEKLY') {
    return raw === 'ANNUALLY' || raw === 'YEARLY' ? 'ANNUAL' : raw;
  }
  if (!raw) return 'MONTHLY';
  throw new BusinessRuleError('Choose a supported recurrence before converting this order.');
}

// Normalizes a billing period into a monthly MRR multiplier.
function monthlyFactorFor(period: string): number {
  switch (period) {
    case 'ANNUAL':
      return 1 / 12;
    case 'QUARTERLY':
      return 1 / 3;
    case 'WEEKLY':
      return 52 / 12;
    default:
      return 1; // MONTHLY
  }
}

function isRecurringProduct(product: { billingType?: unknown; type?: unknown } | null | undefined): boolean {
  if (!product) return false;
  return String(product.billingType ?? '').toUpperCase() === 'RECURRING'
    || String(product.type ?? '').toUpperCase() === 'SUBSCRIPTION';
}

async function resolveRecurringLines(
  prisma: FinancePrisma,
  tenantId: string,
  lineItems: unknown
): Promise<RecurringSubscriptionLine[]> {
  const lines = normalizedCommercialLines(lineItems);
  if (lines.length === 0) return [];

  const productIds = Array.from(
    new Set(lines.map((line) => String(line.productId ?? line.sku ?? '')).filter((id) => id.length > 0))
  );
  if (productIds.length === 0) return [];

  const products = await prisma.product.findMany({
    where: { tenantId, id: { in: productIds } },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  const recurring: RecurringSubscriptionLine[] = [];
  for (const line of lines) {
    const productId = String(line.productId ?? line.sku ?? '');
    if (!productId) continue;
    const product = byId.get(productId) ?? null;
    // Fall back to a line-level billingType flag if the catalog has no record.
    const lineIsRecurring = String(line.billingType ?? '').toUpperCase() === 'RECURRING';
    if (!isRecurringProduct(product) && !lineIsRecurring) continue;

    const quantity = Number(line.quantity ?? 1);
    const unitPrice = Number(line.unitPrice ?? line.listPrice ?? product?.listPrice);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || !Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new BusinessRuleError('Recurring items require a positive whole quantity and valid price.');
    }
    const billingPeriod = recurringPeriodOf(
      line.billingPeriod ?? (product ? product.billingPeriod : undefined)
    );
    const previous = recurring.find(r=>r.productId===productId);
    if (previous) {
      if (previous.billingPeriod !== billingPeriod || previous.unitPrice !== unitPrice) {
        throw new BusinessRuleError('Combine recurring items at the same price and billing period before conversion.');
      }
      previous.quantity += quantity;
      continue;
    }
    recurring.push({
      productId,
      productName: String(line.productName ?? line.name ?? product?.name ?? productId),
      quantity,
      unitPrice,
      billingPeriod,
    });
  }
  return recurring;
}

function assertRfqCreateAuthority(data: RfqInput) {
  const errors: Record<string, string[]> = {};
  if (!hasText(data.dealId)) errors.dealId = ['RFQ creation requires a dealId.'];
  if (!hasText(data.accountId)) errors.accountId = ['RFQ creation requires an accountId.'];
  if (normalizedCommercialLines(data.lineItems).length === 0) {
    errors.lineItems = ['RFQ creation requires at least one normalized line item.'];
  }
  if (Object.keys(errors).length > 0) fieldErrors(errors);
}

function customFieldsOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function hasApprovalPathMetadata(customFields: Record<string, unknown>) {
  return hasText(customFields.approvalPathId) || hasText(customFields.approvalPolicyId) || hasText(customFields.approverId);
}

function quoteRevisionSnapshot(quote: Record<string, unknown>, overrides: Record<string, unknown>) {
  return JSON.parse(JSON.stringify({ ...quote, ...overrides })) as Prisma.InputJsonValue;
}

type CpqTransitionLedgerClient = {
  findUnique(args: Record<string, unknown>): Promise<{
    id: string;
    status: string;
    result: unknown;
    error: unknown;
  } | null>;
  findFirst(args: Record<string, unknown>): Promise<{
    id: string;
    status: string;
    result: unknown;
    error: unknown;
  } | null>;
  findMany?(args: Record<string, unknown>): Promise<Array<{
    id: string;
    tenantId?: string;
    entity?: string;
    entityId?: string;
    action?: string;
    status?: string;
    createdAt?: Date;
  }>>;
  create(args: Record<string, unknown>): Promise<{ id: string }>;
  update(args: Record<string, unknown>): Promise<unknown>;
};

function attachTransitionLedgerId<T>(value: T, transitionLedgerId: string): T {
  if (value && typeof value === 'object') {
    return { ...(value as Record<string, unknown>), transitionLedgerId } as T;
  }
  return value;
}

function cpqTransitionLedger(prisma: FinancePrisma): CpqTransitionLedgerClient | undefined {
  return (prisma as unknown as { cpqTransitionLedger?: CpqTransitionLedgerClient }).cpqTransitionLedger;
}

/**
 * Exported because the routes hit the same boundary: a zod-parsed record is
 * Record<string, unknown>, and a Prisma Json column accepts InputJsonValue.
 * JSON round-tripping is the conversion the column itself performs, so doing it
 * here means the cast below is earned rather than used to silence the compiler.
 */
export function jsonSafe(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
}

function transitionResultStatus(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const row = result as Record<string, unknown>;
  if (hasText(row.status)) return String(row.status);
  for (const key of ['quote', 'discountRequest', 'order', 'rfq', 'revision']) {
    const nested = row[key];
    if (nested && typeof nested === 'object' && hasText((nested as Record<string, unknown>).status)) {
      return String((nested as Record<string, unknown>).status);
    }
  }
  return null;
}

function structuredError(error: unknown): Prisma.InputJsonValue {
  if (error instanceof Error) {
    const details = error instanceof NexusError ? error.details : undefined;
    return jsonSafe({
      name: error.name,
      message: error.message,
      details,
    });
  }
  return jsonSafe({ message: String(error) });
}

function transitionMetadata(meta: CpqTransitionMeta, transitionLedgerId?: string) {
  return compactPayload({
    transitionLedgerId,
    idempotencyKey: meta.idempotencyKey,
    correlationId: meta.correlationId,
    approvalRequestId: meta.approvalRequestId,
    sourceEventId: meta.sourceEventId,
    source: meta.source,
  });
}

// BL-04: allocate Order/RFQ numbers via the atomic DocumentSequence counter
// (race-free, gapless) instead of the old count()+1 read-then-write. Accepts any
// SqlRunner (base client or a $transaction client) so callers allocate inside the
// same transaction as the record insert.
async function generateOrderNumber(client: SqlRunner, tenantId: string): Promise<string> {
  const year = new Date().getUTCFullYear();
  const seq = await allocateDocumentNumber(client, tenantId, 'order', String(year));
  return `ORD-${year}-${String(seq).padStart(5, '0')}`;
}

async function generateRfqNumber(client: SqlRunner, tenantId: string): Promise<string> {
  const seq = await allocateDocumentNumber(client, tenantId, 'rfq', 'ALL');
  return `RFQ-${String(seq).padStart(6, '0')}`;
}

/**
 * RR-H9 — commit promo-code redemptions at ORDER COMMIT (quote → order), the
 * only point a promo is actually consumed. The pricing engine no longer bumps
 * `uses` on preview/calculate, so a promo can be previewed any number of times
 * without eroding its cap.
 *
 * The increment is a single atomic `UPDATE … WHERE uses < maxUses RETURNING`,
 * so Postgres evaluates the cap under a row lock and two concurrent conversions
 * can never push a capped promo past `maxUses`. Run it INSIDE the conversion
 * transaction so a rejected redemption (cap reached) rolls back the whole order.
 *
 * A zero-row result is disambiguated: a genuinely capped promo rejects the
 * commit; a promo that has since been deleted/deactivated is skipped (its
 * discount is already baked into the quote's stored line items).
 */
async function commitPromoRedemptions(
  client: SqlRunner,
  tenantId: string,
  appliedPromos: unknown
): Promise<void> {
  const codes = Array.from(
    new Set(
      (Array.isArray(appliedPromos) ? appliedPromos : []).filter(
        (c): c is string => typeof c === 'string' && c.trim().length > 0
      )
    )
  );
  for (const code of codes) {
    const updated = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      UPDATE "PromoCode"
      SET "uses" = "uses" + 1, "updatedAt" = now()
      WHERE "tenantId" = ${tenantId}
        AND "code" = ${code}
        AND "isActive" = true
        AND ("maxUses" IS NULL OR "uses" < "maxUses")
      RETURNING "id"
    `);
    if (updated.length === 0) {
      const capped = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id" FROM "PromoCode"
        WHERE "tenantId" = ${tenantId}
          AND "code" = ${code}
          AND "isActive" = true
          AND "maxUses" IS NOT NULL
          AND "uses" >= "maxUses"
        LIMIT 1
      `);
      if (capped.length > 0) {
        throw new BusinessRuleError(
          `Promo code "${code}" has reached its redemption cap and cannot be committed to an order`
        );
      }
    }
  }
}

function escapeHtml(value: unknown) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatMoney(value: unknown, currency: string) {
  const n = Number(value ?? 0);
  return `${currency} ${new Intl.NumberFormat('en-US', { minimumFractionDigits: precision(currency), maximumFractionDigits: precision(currency) }).format(n)}`;
}

function quoteLines(quote: { lineItems: unknown }) {
  return Array.isArray(quote.lineItems) ? (quote.lineItems as Array<Record<string, unknown>>) : [];
}

function renderDefaultQuoteHtml(quote: Record<string, unknown>) {
  const currency = String(quote.currency ?? 'USD');
  const expiry = quote.expiresAt ?? quote.validUntil;
  const rows = quoteLines({ lineItems: quote.lineItems })
    .map((line) => {
      const qty = Number(line.quantity ?? 1);
      const unit = Number(line.unitPrice ?? 0);
      const total = Number(line.total ?? qty * unit);
      return `<tr>
        <td>${escapeHtml(line.productName ?? line.name ?? 'Item')}</td>
        <td>${escapeHtml(line.description ?? '')}</td>
        <td class="num">${qty}</td>
        <td class="num">${formatMoney(unit, currency)}</td>
        <td class="num">${Number(Number(line.discountPercent ?? 0).toFixed(2))}%</td>
        <td class="num">${Number(Number(line.taxPercent ?? 0).toFixed(4))}%</td>
        <td class="num">${formatMoney(total, currency)}</td>
      </tr>`;
    })
    .join('');

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(quote.quoteNumber)}</title>
  <style>
    body { font-family: Arial, sans-serif; color: #0f172a; font-size: 12px; }
    .page { max-width: 820px; margin: 0 auto; padding: 32px; }
    .header { display: flex; justify-content: space-between; border-bottom: 2px solid #0f172a; padding-bottom: 16px; }
    .brand { font-size: 22px; font-weight: 800; color: #005baf; }
    .meta { text-align: right; line-height: 1.6; }
    h1 { font-size: 22px; margin: 24px 0 8px; }
    table { width: 100%; border-collapse: collapse; margin-top: 20px; }
    th, td { border: 1px solid #dbe3ef; padding: 8px; vertical-align: top; }
    th { background: #f6f7f8; text-align: left; font-size: 11px; text-transform: uppercase; }
    .num { text-align: right; white-space: nowrap; }
    .summary { width: 320px; margin-left: auto; }
    .summary td { border: none; padding: 5px 0; }
    .summary .total { border-top: 1px solid #94a3b8; font-weight: 800; font-size: 14px; }
    .terms { margin-top: 28px; white-space: pre-wrap; }
  </style>
</head>
<body>
  <div class="page">
    <div class="header">
      <div>
        <div class="brand">${escapeHtml(quote.companyName ?? 'Seller not configured')}</div>
        ${quote.taxRegistrationNo ? '<div>Tax registration: ' + escapeHtml(quote.taxRegistrationNo) + '</div>' : ''}
      </div>
      <div class="meta">
        <div><strong>Quote:</strong> ${escapeHtml(quote.quoteNumber)}</div>
        <div><strong>Version:</strong> ${escapeHtml(quote.version)}</div>
        <div><strong>Expires:</strong> ${escapeHtml(expiry instanceof Date ? expiry.toISOString().slice(0, 10) : String(expiry ?? '-').slice(0, 10))}</div>
      </div>
    </div>
    <h1>${escapeHtml(quote.name)}</h1>
    ${quote.accountName ? '<p>Account: ' + escapeHtml(quote.accountName) + '</p>' : ''}
    <table>
      <thead><tr><th>Item</th><th>Description</th><th class="num">Qty</th><th class="num">Net unit</th><th class="num">Discount</th><th class="num">Tax</th><th class="num">Net total</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <table class="summary">
      <tr><td>Subtotal</td><td class="num">${formatMoney(quote.subtotal, currency)}</td></tr>
      <tr><td>Discount</td><td class="num">${formatMoney(quote.discountAmount ?? quote.discountTotal, currency)}</td></tr>
      <tr><td>Tax</td><td class="num">${formatMoney(quote.taxAmount ?? quote.taxTotal, currency)}</td></tr>
      <tr class="total"><td>Total</td><td class="num">${formatMoney(quote.total, currency)}</td></tr>
    </table>
    <div class="terms">
      <h3>Terms</h3>
      <p>${escapeHtml(quote.terms ?? '')}</p>
    </div>
  </div>
</body>
</html>`;
}

function replaceTemplateVariables(template: string, quote: Record<string, unknown>) {
  assertTemplateContent({ name: 'Stored template', body: template });
  return template.replaceAll(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_match, key: string) => {
    if (key === 'lineItems') {
      return '<ul>' + quoteLines({ lineItems: quote.lineItems }).map(line =>
        '<li>' + escapeHtml(line.productName ?? line.name ?? 'Item') + ' × ' +
        escapeHtml(line.quantity) + ' · ' + escapeHtml(formatMoney(line.total ?? Number(line.quantity) * Number(line.unitPrice),
          String(quote.currency))) + '</li>').join('') + '</ul>';
    }
    if (key === 'expiresAt' || key === 'validUntil') {
      const date = quote[key] ?? quote.validUntil ?? quote.expiresAt;
      return escapeHtml(date instanceof Date ? date.toISOString().slice(0, 10) : date);
    }
    return escapeHtml(quote[key]);
  });
}

async function buildQuoteDocumentContent(format: 'HTML' | 'PDF' | 'DOCX', renderedHtml: string, quote: Record<string, unknown>, custom: boolean) {
  if (format === 'HTML') return Buffer.from(renderedHtml, 'utf8');
  if (format === 'DOCX') return buildQuoteDocxBuffer(quote, custom ? renderedHtml : undefined);
  return generatePDF(renderedHtml);
}

// Fulfillment maps must distinguish repeated SKUs. Keep the traditional key
// when unambiguous and persist a stable identifier for every collision.
export function orderLines(input: unknown): Prisma.InputJsonValue {
  if (!Array.isArray(input)) throw new BusinessRuleError('Order lines must be an array.');
  const keys = input.map((line, i) => String(line.id ?? line.lineId ?? line.productId ?? line.sku ?? ('line-' + i)));
  const unique = new Set(keys);
  if (unique.size === keys.length) return input;
  return input.map((line, i) => {
    const key = keys[i]!;
    if (keys.indexOf(key) === keys.lastIndexOf(key)) return line;
    let id = 'order-line-' + i;
    while (unique.has(id)) id += '-';
    unique.add(id);
    return { ...line, id };
  });
}

function checksum(buffer: Buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function quoteDocumentContentType(format: 'HTML' | 'PDF' | 'DOCX') {
  if (format === 'DOCX') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (format === 'PDF') return 'application/pdf';
  return 'text/html';
}

function compactPayload(payload: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined));
}

export function createCommercialRecordsUseCase(deps: CommercialRecordsUseCaseDeps) {
  const { prisma, quotes, discountRequests, pricingEngine } = deps;

  async function emitCommercialEvent(
    ctx: EngineContext,
    input: {
      type: string;
      aggregateType: string;
      aggregateId: string;
      payload: Record<string, unknown>;
      topic?: string;
    },
    client: Pick<FinancePrisma, 'outboxMessage'> = prisma,
  ) {
    const tenantId = actor(ctx).tenantId;
    const topic = input.topic ?? TOPICS.QUOTES;
    const eventPayload = compactPayload({
      type: input.type,
      tenantId,
      occurredAt: ctx.now.toISOString(),
      actorId: actor(ctx).userId,
      ...input.payload,
    });
    const headers = {
      eventType: input.type,
      source: 'finance-service',
      tenantId,
      aggregateType: input.aggregateType,
    };

    await client.outboxMessage.create({
      data: {
        topic,
        key: input.aggregateId,
        payload: jsonSafe(eventPayload),
        tenantId,
        aggregateType: input.aggregateType,
        aggregateId: input.aggregateId,
        eventType: input.type,
        correlationId: ctx.audit.correlationId ?? ctx.audit.requestId ?? input.type,
        headers: jsonSafe(headers),
        status: 'PENDING',
        retryCount: 0,
      },
    });

    // NO direct producer.publish here — the outbox row above IS the delivery.
    //
    // This used to ALSO publish directly, so every commercial event reached Kafka
    // twice: once from this call and once when outbox-relay drained the row. The
    // consumer's idempotency store dedups by eventId, but the two copies get
    // DIFFERENT ids (the direct copy is assigned a fresh uuid inside
    // producer.publish), so nothing collapsed them. Every downstream reader saw
    // each event twice — analytics counted every quote/order twice, so summed
    // money in the read model was exactly 2x reality.
    //
    // It was also unsafe: the direct publish fired even when the surrounding
    // transaction later rolled back, emitting a phantom event for a record that
    // does not exist. Relay-only delivery is the whole point of an outbox.
    // Verified on prod: relay drains this table (150/150 SENT, 0 PENDING).
  }

  // A buyer signature and a plain acceptance both close the offer. The CRM,
  // notification and order consumers all subscribe to this canonical event.
  async function emitAcceptedQuote(
    tx: Prisma.TransactionClient, ctx: EngineContext, quote: Quote, meta: CpqTransitionMeta,
    transitionLedgerId?: string,
  ) {
    const milestones = await policyFor(tx as FinancePrisma, actor(ctx).tenantId);
    await emitCommercialEvent(ctx, {
      type: 'quote.accepted',
      aggregateType: 'quote',
      aggregateId: quote.id,
      payload: {
        milestones,
        acceptedVersion: quote.version,
        quoteId: quote.id,
        quoteNumber: quote.quoteNumber,
        accountId: quote.accountId,
        contactId: quote.contactId,
        dealId: quote.dealId,
        status: quote.status,
        netAmount: Number(new Prisma.Decimal(quote.total).minus(quote.taxAmount ?? 0).toFixed(precision(quote.currency))),
        total: Number(quote.total.toFixed(precision(quote.currency))),
        currency: quote.currency,
        metadata: transitionMetadata(meta, transitionLedgerId),
      },
    }, tx);
  }

  // An order, its subscription lines and all related events must commit together.
  async function createSubscriptionsForOrder(
    tx: Prisma.TransactionClient,
    ctx: EngineContext,
    quote: {
      id: string;
      quoteNumber?: string | null;
      accountId: string;
      currency?: string | null;
      lineItems: unknown;
    },
    order: { id: string; orderNumber?: string | null; accountId: string; currency?: string | null }
  ): Promise<void> {
    const tenantId = actor(ctx).tenantId;
    const recurringLines = await resolveRecurringLines(tx as FinancePrisma, tenantId, quote.lineItems);
    if (recurringLines.length === 0) return;

    const currency = String(order.currency ?? quote.currency ?? 'USD');
    checkBillingCurrency(currency);
    const startDate = ctx.now;
    for (const line of recurringLines) {
      const nextBillingDate = advancePeriod(startDate, line.billingPeriod);
      const periods = Math.round(monthlyFactorFor(line.billingPeriod) * 12);
      const arr = new Prisma.Decimal(line.unitPrice).times(line.quantity).times(periods).toDecimalPlaces(2);
      const mrr = arr.div(12).toDecimalPlaces(2);

      // Idempotency: skip if a subscription for this account+product already
      // exists (the schema enforces @@unique([tenantId, accountId, productId])).
      const existing = await tx.subscription.findFirst({
        where: { tenantId, accountId: order.accountId, productId: line.productId },
      });
      if (existing) {
        const existingFields = customFieldsOf(existing.customFields);
        // Already linked to this order → nothing to do (idempotent replay).
        if (String(existingFields.sourceOrderId ?? '') === order.id) continue;
        throw new BusinessRuleError('This account already has a subscription for this product. Review it before creating another order.');
      }

      const subscription = await tx.subscription.create({
          data: {
            tenantId,
            accountId: order.accountId,
            productId: line.productId,
            planName: line.productName,
            status: 'ACTIVE',
            quantity: line.quantity,
            unitPrice: new Prisma.Decimal(line.unitPrice),
            currency,
            billingPeriod: line.billingPeriod,
            billingDay: startDate.getUTCDate(),
            startDate,
            mrr: new Prisma.Decimal(mrr),
            arr: new Prisma.Decimal(arr),
            nextBillingDate,
            customFields: {
              sourceOrderId: order.id,
              sourceOrderNumber: order.orderNumber ?? null,
              sourceQuoteId: quote.id,
              sourceQuoteNumber: quote.quoteNumber ?? null,
            } as Prisma.InputJsonValue,
          },
        });
      await emitCommercialEvent(ctx, {
        topic: TOPICS.CONTRACTS,
        type: 'subscription.created',
        aggregateType: 'subscription',
        aggregateId: subscription.id,
        payload: {
          subscriptionId: subscription.id,
          accountId: subscription.accountId,
          productId: subscription.productId,
          planName: subscription.planName,
          status: subscription.status,
          quantity: subscription.quantity,
          unitPrice: Number(subscription.unitPrice),
          currency: subscription.currency,
          billingPeriod: subscription.billingPeriod,
          mrr: Number(subscription.mrr),
          arr: Number(subscription.arr),
          startDate: subscription.startDate.toISOString(),
          nextBillingDate: subscription.nextBillingDate?.toISOString() ?? null,
          sourceOrderId: order.id,
          sourceOrderNumber: order.orderNumber ?? null,
          sourceQuoteId: quote.id,
          sourceQuoteNumber: quote.quoteNumber ?? null,
        },
      }, tx);
    }
  }

  async function persistCpqTransition<T>(
    ctx: EngineContext,
    input: CpqTransitionMeta & {
      entity: CpqEntity;
      entityId: string;
      action: string;
      previousStatus?: string | null;
      nextStatus?: string | null;
    },
    execute: (transitionLedgerId?: string) => Promise<T>
  ): Promise<T> {
    const ledger = cpqTransitionLedger(prisma);
    const tenantId = actor(ctx).tenantId;
    const idempotencyKey = input.idempotencyKey;
    if (!ledger || !hasText(idempotencyKey)) {
      return execute();
    }

    // Look the row up by its five scalar components (which ARE the members of
    // the `@@unique([tenantId, entity, entityId, action, idempotencyKey])`), via
    // findFirst rather than findUnique's compound-key locator. The generated
    // Prisma client's runtime intermittently fails to resolve that compound
    // unique key (rejects it as an "unknown argument"), which 500'd EVERY CPQ
    // state transition — the entire quote-to-cash write path. Scalar filters are
    // always valid and select the same single row.
    const existing = await ledger.findFirst({
      where: {
        tenantId,
        entity: input.entity,
        entityId: input.entityId,
        action: input.action,
        idempotencyKey,
      },
    });
    if (existing?.status === 'SUCCEEDED') {
      return existing.result as T;
    }
    if (existing?.status === 'STARTED') {
      throw new BusinessRuleError('CPQ transition is already in progress', { ledgerId: existing.id });
    }
    if (existing?.status === 'FAILED') {
      throw new BusinessRuleError('CPQ transition previously failed', { ledgerId: existing.id, error: existing.error });
    }

    const started = await ledger.create({
      data: {
        tenantId,
        entity: input.entity,
        entityId: input.entityId,
        action: input.action,
        idempotencyKey,
        correlationId: input.correlationId ?? ctx.audit.correlationId ?? ctx.audit.requestId ?? null,
        actorId: actor(ctx).userId,
        source: input.source ?? ctx.audit.source ?? null,
        sourceEventId: input.sourceEventId ?? null,
        approvalRequestId: input.approvalRequestId ?? null,
        previousStatus: input.previousStatus ?? null,
        nextStatus: null,
        status: 'STARTED',
      },
    });

    try {
      const result = attachTransitionLedgerId(await execute(started.id), started.id);
      await ledger.update({
        where: { id: started.id },
        data: {
          status: 'SUCCEEDED',
          nextStatus: input.nextStatus ?? transitionResultStatus(result),
          result: jsonSafe(result),
        },
      });
      return result;
    } catch (error) {
      // A hold commits no CPQ state. Release this retry key so the exact same
      // request can resume after Finance authorizes it.
      if (error instanceof NexusError && ['CREDIT_HOLD', 'CREDIT_BLOCKED', 'CREDIT_FX_MISSING'].includes(error.code)) {
        await prisma.cpqTransitionLedger.deleteMany({ where: { id: started.id, tenantId, status: 'STARTED' } });
        throw error;
      }
      await ledger.update({
        where: { id: started.id },
        data: {
          status: 'FAILED',
          error: structuredError(error),
        },
      }).catch(() => undefined);
      throw error;
    }
  }

  async function transitionCpqEntity(command: CpqTransitionCommand) {
    if (!hasText(command.tenantId)) {
      throw new BusinessRuleError('CPQ transition requires tenant scope');
    }
    if (!hasText(command.actorId)) {
      throw new BusinessRuleError('CPQ transition requires actor scope');
    }

    if (command.entity === 'rfq' && [
      'SUBMIT_FOR_REVIEW',
      'START_REVIEW',
      'RETURN_FOR_CHANGES',
      'MARK_READY_FOR_QUOTE',
      'RECORD_RESPONSE',
      'CANCEL',
      'CONVERT_TO_QUOTE',
    ].includes(command.action)) {
      const rfq = await prisma.rFQ.findFirst({ where: { id: command.entityId, tenantId: command.tenantId, deletedAt: null } });
      if (!rfq) throw new NotFoundError('RFQ', command.entityId);
      if (command.action === 'SUBMIT_FOR_REVIEW' && !['DRAFT'].includes(String(rfq.status))) {
        throw new BusinessRuleError(`RFQ cannot be submitted for review from status ${rfq.status}`);
      }
      if (command.action === 'START_REVIEW' && rfq.status !== 'SENT') {
        throw new BusinessRuleError(`RFQ review can only start from SENT status (current: ${rfq.status})`);
      }
      if (command.action === 'RETURN_FOR_CHANGES') {
        if (!['SENT', 'REVIEWING'].includes(String(rfq.status))) {
          throw new BusinessRuleError(`RFQ cannot be returned from status ${rfq.status}`);
        }
        if (!hasText(command.payload?.reason)) {
          throw new BusinessRuleError('RFQ return requires a reason');
        }
      }
      if (command.action === 'MARK_READY_FOR_QUOTE' && rfq.status !== 'REVIEWING') {
        throw new BusinessRuleError(`RFQ can only be marked ready from REVIEWING status (current: ${rfq.status})`);
      }
      if (command.action === 'RECORD_RESPONSE' && !['SENT', 'REVIEWING'].includes(String(rfq.status))) {
        throw new BusinessRuleError(`RFQ response cannot be recorded from status ${rfq.status}`);
      }
      if (command.action === 'CANCEL') {
        if (['CONVERTED', 'CANCELLED'].includes(String(rfq.status))) {
          throw new BusinessRuleError(`RFQ cannot be cancelled from status ${rfq.status}`);
        }
        if (!hasText(command.payload?.reason)) {
          throw new BusinessRuleError('RFQ cancellation requires a reason');
        }
      }
      if (command.action === 'CONVERT_TO_QUOTE' && !RFQ_CONVERTIBLE_STATUSES.has(String(rfq.status))) {
        throw new BusinessRuleError(`RFQ must be reviewed/responded before quote conversion (current: ${rfq.status})`);
      }
      if (['SUBMIT_FOR_REVIEW', 'MARK_READY_FOR_QUOTE', 'CONVERT_TO_QUOTE'].includes(command.action) && (!rfq.accountId || !rfq.dealId)) {
        throw new BusinessRuleError('RFQ must be linked to an account and deal before this transition');
      }
      if (['SUBMIT_FOR_REVIEW', 'MARK_READY_FOR_QUOTE', 'CONVERT_TO_QUOTE'].includes(command.action) && normalizedCommercialLines(rfq.lineItems).length === 0) {
        throw new BusinessRuleError('RFQ transition requires at least one valid product line');
      }
      return rfq;
    }

    if (command.entity === 'quote' && command.action === 'CONVERT_TO_ORDER') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      if (!['ACCEPTED'].includes(quote.status)) {
        throw new BusinessRuleError('Only accepted/signed quotes can be converted to orders');
      }
      await verifyQuoteRelease(prisma, command.tenantId, quote, ctxDate(command));
      const latestRevision = await prisma.quoteRevision.findFirst({
        where: { tenantId: command.tenantId, quoteId: quote.id },
        orderBy: { version: 'desc' },
      });
      if (!latestRevision || latestRevision.version !== quote.version || latestRevision.status !== quote.status) {
        throw new BusinessRuleError('Quote revision is stale, superseded, or missing');
      }
      if (['VOID', 'EXPIRED', 'CONVERTED', 'REJECTED'].includes(String(latestRevision.status))) {
        throw new BusinessRuleError(`Quote revision ${latestRevision.version} cannot be converted in status ${latestRevision.status}`);
      }
      const existingOrder = await prisma.salesOrder.findFirst({
        where: {
          tenantId: command.tenantId,
          quoteId: quote.id,
          status: { not: 'CANCELLED' },
        },
      });
      if (existingOrder) {
        throw new BusinessRuleError(
          `Quote already converted to active order ${existingOrder.orderNumber ?? existingOrder.id}`
        );
      }
      return quote;
    }

    if (command.entity === 'quote' && command.action === 'SUBMIT_FOR_APPROVAL') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      if (!canSubmitQuote(quote)) {
        throw new BusinessRuleError(`Quote cannot be submitted for approval from status ${quote.status}`);
      }
      const customFields = customFieldsOf(quote.customFields);
      if (!hasApprovalPathMetadata(customFields) && !quote.approvalRequired) {
        throw new BusinessRuleError('Quote approval submission requires approval policy or approval request reference');
      }
      return quote;
    }

    if (command.entity === 'quote' && command.action === 'APPROVE') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      if (quote.status !== 'PENDING_APPROVAL') {
        throw new BusinessRuleError(`Quote approval requires PENDING_APPROVAL status (current: ${quote.status})`);
      }
      if (!hasText(command.payload?.approvalRequestId) && !hasText(command.payload?.systemAuthority)) {
        throw new BusinessRuleError('Quote approval requires approval request reference');
      }
      return quote;
    }

    if (command.entity === 'quote' && command.action === 'REJECT') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      const customerRejection = command.payload?.customerRejection === true;
      if (customerRejection && !['SENT', 'VIEWED'].includes(quote.status)) {
        throw new BusinessRuleError(`Customer quote rejection requires sent/viewed status (current: ${quote.status})`);
      }
      if (!customerRejection && quote.status !== 'PENDING_APPROVAL') {
        throw new BusinessRuleError(`Quote rejection requires PENDING_APPROVAL status (current: ${quote.status})`);
      }
      if (!hasText(command.payload?.rejectionReason)) {
        throw new BusinessRuleError('Quote rejection requires a rejection reason');
      }
      return quote;
    }

    if (command.entity === 'quote' && command.action === 'ACCEPT') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      if (!['SENT', 'VIEWED'].includes(quote.status)) {
        throw new BusinessRuleError(`Quote acceptance requires sent/viewed status (current: ${quote.status})`);
      }
      if (quote.expiresAt && quote.expiresAt.getTime() <= ctxDate(command).getTime()) {
        throw new BusinessRuleError('Expired quotes cannot be accepted');
      }
      return quote;
    }

    if (command.entity === 'quote' && command.action === 'VOID') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      if (!['DRAFT', 'SENT', 'VIEWED'].includes(quote.status)) {
        throw new BusinessRuleError(`Quote void requires draft/sent/viewed status (current: ${quote.status})`);
      }
      if (!hasText(command.payload?.reason)) {
        throw new BusinessRuleError('Quote void requires a reason');
      }
      return quote;
    }

    if (command.entity === 'quote' && command.action === 'EXPIRE') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      const activeCustomerFacingStatuses = new Set(['APPROVED', 'SENT', 'VIEWED']);
      const finalStatuses = new Set(['SIGNED', 'ACCEPTED', 'CONVERTED', 'CONVERTED_TO_ORDER', 'VOID', 'SUPERSEDED', 'EXPIRED', 'REJECTED']);
      if (finalStatuses.has(String(quote.status))) {
        throw new BusinessRuleError(`Quote expiry is blocked for final status ${quote.status}`);
      }
      if (!activeCustomerFacingStatuses.has(String(quote.status))) {
        throw new BusinessRuleError(`Quote expiry requires approved/sent/viewed status (current: ${quote.status})`);
      }
      const latestRevision = await prisma.quoteRevision.findFirst({
        where: { tenantId: command.tenantId, quoteId: quote.id },
        orderBy: { version: 'desc' },
      });
      if (!latestRevision || latestRevision.version !== quote.version) {
        throw new BusinessRuleError('Quote revision is stale, superseded, or missing');
      }
      const expiry = [quote.expiresAt, quote.validUntil].filter((date): date is Date => !!date)
        .sort((a, b) => a.getTime() - b.getTime())[0];
      const force = command.payload?.force === true;
      const systemOrAdminAuthority = command.actorId === 'system'
        || hasText(command.payload?.systemAuthority)
        || command.payload?.adminOverride === true;
      if ((!expiry || expiry.getTime() > ctxDate(command).getTime()) && !(force && systemOrAdminAuthority)) {
        throw new BusinessRuleError('Quote cannot be expired before its expiry date');
      }
      return quote;
    }

    if (command.entity === 'quote' && command.action === 'SEND_TO_CUSTOMER') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      // Sendable when APPROVED, or when it's a plain DRAFT that never required
      // approval. Previously a no-approval-needed quote was stuck in DRAFT forever
      // (submit-for-approval no-ops with no matrix rule, and send demanded APPROVED)
      // — deadlocking quote-to-cash for the common case.
      const sendableDraft = quote.status === 'DRAFT' && !quote.approvalRequired;
      if (quote.status !== 'APPROVED' && !sendableDraft) {
        throw new BusinessRuleError(`Quote cannot be sent before approval (current: ${quote.status})`);
      }
      await verifyQuoteRelease(prisma, command.tenantId, quote, ctxDate(command));
      const latestRevision = await prisma.quoteRevision.findFirst({
        where: { tenantId: command.tenantId, quoteId: quote.id },
        orderBy: { version: 'desc' },
      });
      if (!latestRevision || latestRevision.version !== quote.version || latestRevision.status !== quote.status) {
        throw new BusinessRuleError('Quote revision is stale, superseded, or missing');
      }
      const rendered = await prisma.quoteDocument.findFirst({
        where: { tenantId: command.tenantId, quoteId: quote.id, status: 'RENDERED' },
        orderBy: { createdAt: 'desc' },
      });
      if (!rendered) {
        throw new BusinessRuleError('Quote must have a rendered customer package before sending');
      }
      if (!quote.contactId) throw new BusinessRuleError('Choose the buyer on the quote before sending.');
      if (customFieldsOf(rendered.renderData).quoteVersion !== quote.version || !rendered.contentBase64) {
        throw new BusinessRuleError('Render the current quote version before sending.');
      }
      packageEvidence(quote, rendered, quote.version);
      return { ...quote, packageId: rendered.id };
    }

    if (command.entity === 'quote' && command.action === 'REQUEST_SIGNATURE') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      if (!['SENT', 'VIEWED'].includes(quote.status)) {
        throw new BusinessRuleError(`Quote signature request requires sent or viewed status (current: ${quote.status})`);
      }
      await verifyQuoteRelease(prisma, command.tenantId, quote, ctxDate(command));
      return quote;
    }

    if (command.entity === 'quote' && command.action === 'MARK_SIGNED') {
      const quote = await prisma.quote.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!quote) throw new NotFoundError('Quote', command.entityId);
      if (!['SENT', 'VIEWED'].includes(quote.status)) {
        throw new BusinessRuleError(`Quote signature completion requires sent/viewed status (current: ${quote.status})`);
      }
      await verifyQuoteRelease(prisma, command.tenantId, quote, ctxDate(command));
      return quote;
    }

    if (command.entity === 'drq' && ['SUBMIT_FOR_APPROVAL', 'APPROVE', 'REJECT', 'APPLY_TO_QUOTE_REVISION'].includes(command.action)) {
      const request = await prisma.discountRequest.findFirst({ where: { id: command.entityId, tenantId: command.tenantId } });
      if (!request) throw new NotFoundError('DiscountRequest', command.entityId);
      const customFields = customFieldsOf(request.customFields);
      const quoteRevisionId = String(command.payload?.quoteRevisionId ?? customFields.quoteRevisionId ?? '');
      if (!hasText(quoteRevisionId)) {
        throw new BusinessRuleError('DRQ transition requires quoteRevisionId');
      }
      if (command.action === 'SUBMIT_FOR_APPROVAL' && !['DRAFT', 'PENDING'].includes(request.status)) {
        throw new BusinessRuleError(`DRQ cannot be submitted from status ${request.status}`);
      }
      if (command.action === 'SUBMIT_FOR_APPROVAL') {
        if (Number(request.requestedDiscountPercent) <= 0) {
          throw new BusinessRuleError('DRQ submit requires a discount percent');
        }
        if (!hasText(request.reasonCode)) {
          throw new BusinessRuleError('DRQ submit requires a reason code');
        }
        if (!hasText(request.reasonNotes)) {
          throw new BusinessRuleError('DRQ submit requires reason notes');
        }
        if (request.winningProbabilityIfApproved === null || request.winningProbabilityIfApproved === undefined) {
          throw new BusinessRuleError('DRQ submit requires winning probability');
        }
        const quote = await prisma.quote.findFirst({ where: { id: request.quoteId, tenantId: command.tenantId } });
        if (!quote) throw new NotFoundError('Quote', request.quoteId);
        const revision = await prisma.quoteRevision.findFirst({
          where: { id: quoteRevisionId, tenantId: command.tenantId, quoteId: quote.id },
        });
        if (!revision || revision.version !== quote.version) {
          throw new BusinessRuleError('DRQ quote revision is stale, superseded, or missing');
        }
      }
      if (command.action === 'APPROVE' && request.status !== 'PENDING') {
        throw new BusinessRuleError(`DRQ approval requires PENDING status (current: ${request.status})`);
      }
      if (command.action === 'REJECT') {
        if (request.status !== 'PENDING') {
          throw new BusinessRuleError(`DRQ rejection requires PENDING status (current: ${request.status})`);
        }
        if (!hasText(command.payload?.rejectionReason)) {
          throw new BusinessRuleError('DRQ rejection requires a rejection reason');
        }
      }
      if (command.action === 'APPLY_TO_QUOTE_REVISION' && request.status !== 'APPROVED') {
        throw new BusinessRuleError(`DRQ must be approved before applying to a quote revision (current: ${request.status})`);
      }
      return request;
    }

    return null;
  }

  function ctxDate(command: CpqTransitionCommand) {
    const at = command.payload?.now;
    return at instanceof Date ? at : new Date();
  }

  function expiryBucket(date: Date) {
    return date.toISOString().slice(0, 10);
  }

  async function transitionRfq(
    ctx: EngineContext,
    id: string,
    action: string,
    nextStatus: string,
    eventType: string,
    meta: CpqTransitionMeta = {},
    payload: Record<string, unknown> = {}
  ) {
    const tenantId = actor(ctx).tenantId;
    return persistCpqTransition(ctx, {
      entity: 'rfq',
      entityId: id,
      action,
      nextStatus,
      ...meta,
    }, async (transitionLedgerId) => {
      const rfq = await transitionCpqEntity({
        tenantId,
        actorId: actor(ctx).userId,
        entity: 'rfq',
        entityId: id,
        action,
        idempotencyKey: meta.idempotencyKey,
        payload: { now: ctx.now, ...payload },
      }) as Awaited<ReturnType<typeof prisma.rFQ.findFirst>>;
      if (!rfq) throw new NotFoundError('RFQ', id);
      const updateData: Prisma.RFQUpdateInput = { status: nextStatus as never };
      if (hasText(payload.reason)) {
        updateData.internalNotes = `${rfq.internalNotes ? `${rfq.internalNotes}\n` : ''}${action}: ${String(payload.reason)}`;
      }
      if (payload.response && typeof payload.response === 'object') {
        const currentResponses = Array.isArray(rfq.vendorResponses) ? rfq.vendorResponses : [];
        updateData.vendorResponses = [
          { ...(payload.response as Record<string, unknown>), recordedById: actor(ctx).userId, recordedAt: ctx.now.toISOString() },
          ...currentResponses,
        ] as Prisma.InputJsonValue;
      }
      const updated = await prisma.rFQ.update({
        where: { id: rfq.id, tenantId, status: rfq.status, updatedAt: rfq.updatedAt, deletedAt: null },
        data: updateData,
      });
      await emitCommercialEvent(ctx, {
        type: eventType,
        aggregateType: 'rfq',
        aggregateId: rfq.id,
        payload: {
          rfqId: rfq.id,
          rfqNumber: rfq.rfqNumber,
          accountId: rfq.accountId,
          contactId: rfq.contactId,
          dealId: rfq.dealId,
          previousStatus: rfq.status,
          status: nextStatus,
          reason: payload.reason,
          metadata: transitionMetadata(meta, transitionLedgerId),
        },
      });
      return updated;
    });
  }

  return {
    transitionCpqEntity,

    // Only approval-service owns quorum, sequencing and approver identities.
    async approveQuoteLevel(ctx: EngineContext, id: string) {
      const tenantId = actor(ctx).tenantId;
      const quote = await prisma.quote.findFirst({ where: { id, tenantId } });
      if (!quote) throw new NotFoundError('Quote', id);
      if (quote.status !== 'PENDING_APPROVAL') {
        throw new BusinessRuleError(
          `Only quotes pending approval can be approved (current status: ${quote.status})`
        );
      }
      // A quote in a currency with no rate to the tenant's base currency has no
      // base total, so approving it would let a document through whose base
      // figure is unknown. The approval is refused, not deferred with a warning,
      // and it names the pair that is missing so the fix is one rate entry away.
      if (
        quote.baseCurrency &&
        quote.baseCurrency !== quote.currency &&
        (quote.exchangeRate === null || quote.baseTotal === null)
      ) {
        throw new BusinessRuleError(
          `No exchange rate ${quote.currency}->${quote.baseCurrency}: this quote has no base-currency total, so it cannot be approved until a rate for that pair exists`
        );
      }
      throw new BusinessRuleError('Decide the linked request in Approvals. A quote cannot be approved directly.');
    },

    async approveQuoteFromApproval(ctx: EngineContext, quoteId: string, input: ApprovalTransitionInput) {
      const tenantId = actor(ctx).tenantId;
      return persistCpqTransition(ctx, {
        entity: 'quote',
        entityId: quoteId,
        action: 'APPROVE',
        idempotencyKey: input.idempotencyKey,
        correlationId: input.correlationId,
        source: 'approval-service',
        sourceEventId: input.sourceEventId,
        approvalRequestId: input.approvalRequestId,
        nextStatus: 'APPROVED',
      }, async (transitionLedgerId) => {
        const quote = await transitionCpqEntity({
          tenantId,
          actorId: input.approvedById ?? actor(ctx).userId,
          entity: 'quote',
          entityId: quoteId,
          action: 'APPROVE',
          idempotencyKey: input.idempotencyKey,
          payload: {
            now: ctx.now,
            approvalRequestId: input.approvalRequestId,
            systemAuthority: 'approval-service',
          },
        }) as Awaited<ReturnType<typeof prisma.quote.findFirst>>;
        if (!quote) throw new NotFoundError('Quote', quoteId);
        assertBoundDecision(quote, input.approvalRequestId, input.approvedById);
        if (quote.baseCurrency && quote.currency !== quote.baseCurrency && (!quote.exchangeRate || quote.baseTotal == null)) {
          throw new BusinessRuleError('No exchange rate for this quote. Reprice before approval.');
        }
        const nextVersion = Number(quote.version ?? 1) + 1;
        const updated = await prisma.$transaction(async tx => {
          const row = await tx.quote.update({
            where: { id: quote.id, tenantId, status: 'PENDING_APPROVAL', version: quote.version },
            data: {
              status: 'APPROVED',
              approvalLevel: quote.requiredApprovalLevel,
              pricingBreakdown: { ...customFieldsOf(quote.pricingBreakdown), approvedDecision: {
                requestId: input.approvalRequestId, approvedById: input.approvedById, version: quote.version,
                discountAmount: String(quote.discountAmount), marginTotal: quote.marginTotal?.toString() ?? null,
                reason: customFieldsOf(quote.pricingBreakdown).reason ?? 'Quote review',
              } } as Prisma.InputJsonValue,
              approvalStatus: 'APPROVED',
              approvedById: input.approvedById ?? actor(ctx).userId,
              approvedAt: ctx.now,
              version: nextVersion,
            },
          });
          await tx.quoteRevision.create({
            data: {
              tenantId,
              quoteId: quote.id,
              version: nextVersion,
              reason: 'quote.approved',
              status: 'APPROVED',
              snapshot: quoteRevisionSnapshot(row as unknown as Record<string, unknown>, {
                status: 'APPROVED',
                approvalStatus: 'APPROVED',
                approvedAt: ctx.now.toISOString(),
                approvalRequestId: input.approvalRequestId ?? null,
                version: nextVersion,
              }),
              createdById: input.approvedById ?? actor(ctx).userId,
            },
          });
          return row;
        });
        await emitCommercialEvent(ctx, {
          type: 'quote.approved',
          aggregateType: 'quote',
          aggregateId: quote.id,
          payload: {
            quoteId: quote.id,
            approvalRequestId: input.approvalRequestId,
            previousStatus: quote.status,
            status: 'APPROVED',
            metadata: transitionMetadata({ ...input, source: 'approval-service' }, transitionLedgerId),
          },
        });
        return updated;
      });
    },

    async rejectQuoteFromApproval(ctx: EngineContext, quoteId: string, input: ApprovalTransitionInput) {
      const tenantId = actor(ctx).tenantId;
      const reason = input.rejectionReason ?? 'Rejected by approval workflow';
      return persistCpqTransition(ctx, {
        entity: 'quote',
        entityId: quoteId,
        action: 'REJECT',
        idempotencyKey: input.idempotencyKey,
        correlationId: input.correlationId,
        source: 'approval-service',
        sourceEventId: input.sourceEventId,
        approvalRequestId: input.approvalRequestId,
        nextStatus: 'REJECTED',
      }, async (transitionLedgerId) => {
      const quote = await transitionCpqEntity({
        tenantId,
        actorId: input.rejectedById ?? actor(ctx).userId,
        entity: 'quote',
        entityId: quoteId,
        action: 'REJECT',
        idempotencyKey: input.idempotencyKey,
        payload: {
          now: ctx.now,
          approvalRequestId: input.approvalRequestId,
          rejectionReason: reason,
          systemAuthority: 'approval-service',
        },
      }) as Awaited<ReturnType<typeof prisma.quote.findFirst>>;
      if (!quote) throw new NotFoundError('Quote', quoteId);
      assertBoundDecision(quote, input.approvalRequestId, input.rejectedById);
      const updated = await prisma.quote.update({
        where: { id: quote.id, tenantId, status: 'PENDING_APPROVAL', version: quote.version },
        data: {
          status: 'REJECTED',
          approvalStatus: 'REJECTED',
          rejectedAt: ctx.now,
          rejectionReason: reason,
          version: { increment: 1 },
        },
      });
      await emitCommercialEvent(ctx, {
        type: 'quote.rejected',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          quoteId: quote.id,
          approvalRequestId: input.approvalRequestId,
          dealId: quote.dealId,
          quoteNumber: quote.quoteNumber,
          total: Number(quote.total.toFixed(precision(quote.currency))),
          previousStatus: quote.status,
          status: 'REJECTED',
          reason,
          metadata: transitionMetadata({ ...input, source: 'approval-service' }, transitionLedgerId),
        },
      });
      return updated;
      });
    },

    async submitQuoteForApproval(ctx: EngineContext, quoteId: string, input: ApprovalTransitionInput) {
      const tenantId = actor(ctx).tenantId;
      return persistCpqTransition(ctx, {
        entity: 'quote',
        entityId: quoteId,
        action: 'SUBMIT_FOR_APPROVAL',
        idempotencyKey: input.idempotencyKey,
        correlationId: input.correlationId,
        source: ctx.audit.source,
        sourceEventId: input.sourceEventId,
        approvalRequestId: input.approvalRequestId,
        nextStatus: 'PENDING_APPROVAL',
      }, async (transitionLedgerId) => {
      const quote = await transitionCpqEntity({
        tenantId,
        actorId: actor(ctx).userId,
        entity: 'quote',
        entityId: quoteId,
        action: 'SUBMIT_FOR_APPROVAL',
        idempotencyKey: input.idempotencyKey,
        payload: {
          now: ctx.now,
          approvalRequestId: input.approvalRequestId,
        },
      }) as Awaited<ReturnType<typeof prisma.quote.findFirst>>;
      if (!quote) throw new NotFoundError('Quote', quoteId);
      const version = quote.version + 1;
      const policy = await currentPolicy(prisma, tenantId, quote);
      const snapshot = customFieldsOf(quote.pricingBreakdown);
      const pricingBreakdown = { ...snapshot, ...policy,
        approvalReasons: [...new Set([...(Array.isArray(snapshot.approvalReasons) ? snapshot.approvalReasons : []), ...policy.reasons])] };
      const requiredApprovalLevel = Math.max(1, quote.requiredApprovalLevel ?? 0, policy.level);
      const approvalRequestId = await requestQuoteDecision(tenantId, { ...quote, requiredApprovalLevel,
        pricingBreakdown: pricingBreakdown as Prisma.JsonValue }, actor(ctx).userId, version);
      const updated = await prisma.$transaction(async tx => {
        const row = await tx.quote.update({
          where: { id: quote.id, tenantId, version: quote.version, status: quote.status },
          data: {
            status: 'PENDING_APPROVAL', approvalRequired: true, approvalStatus: 'PENDING',
            requiredApprovalLevel, pricingBreakdown: { ...pricingBreakdown, approvalRequestId,
              approvalVersion: version } as Prisma.InputJsonValue,
            version,
          },
        });
        await tx.quoteRevision.create({ data: {
          tenantId, quoteId, version, status: row.status, reason: 'quote.submitted_for_approval',
          snapshot: jsonSafe(row), createdById: actor(ctx).userId,
        } });
        return row;
      });
      await emitCommercialEvent(ctx, {
        type: 'quote.submitted_for_approval',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          quoteId: quote.id,
          approvalRequestId,
          previousStatus: quote.status,
          status: 'PENDING_APPROVAL',
          metadata: transitionMetadata({ ...input, approvalRequestId }, transitionLedgerId),
        },
      });
      return updated;
      });
    },

    async submitDiscountRequestForApproval(ctx: EngineContext, discountRequestId: string, input: ApprovalTransitionInput) {
      const tenantId = actor(ctx).tenantId;
      return persistCpqTransition(ctx, {
        entity: 'drq',
        entityId: discountRequestId,
        action: 'SUBMIT_FOR_APPROVAL',
        idempotencyKey: input.idempotencyKey,
        correlationId: input.correlationId,
        source: ctx.audit.source,
        sourceEventId: input.sourceEventId,
        approvalRequestId: input.approvalRequestId,
        nextStatus: 'PENDING',
      }, async (transitionLedgerId) => {
      const request = await transitionCpqEntity({
        tenantId,
        actorId: actor(ctx).userId,
        entity: 'drq',
        entityId: discountRequestId,
        action: 'SUBMIT_FOR_APPROVAL',
        idempotencyKey: input.idempotencyKey,
        payload: {
          now: ctx.now,
          approvalRequestId: input.approvalRequestId,
        },
      }) as Awaited<ReturnType<typeof prisma.discountRequest.findFirst>>;
      if (!request) throw new NotFoundError('DiscountRequest', discountRequestId);
      if (request.approvalRequestId && input.approvalRequestId && request.approvalRequestId !== input.approvalRequestId) {
        throw new BusinessRuleError('Cannot replace the linked approval request.');
      }
      const approvalRequestId = request.approvalRequestId ?? input.approvalRequestId;
      if (!hasText(approvalRequestId)) {
        throw new BusinessRuleError('DRQ submit requires an approval request reference');
      }
      const requestCustomFields = customFieldsOf(request.customFields);
      const updated = await prisma.discountRequest.update({
        where: { id: request.id },
        data: {
          status: 'PENDING',
          approvalRequestId,
          customFields: {
            ...requestCustomFields,
            approvalRequestId,
            submittedAt: ctx.now.toISOString(),
          } as Prisma.InputJsonValue,
        },
      });
      await emitCommercialEvent(ctx, {
        type: 'drq.requested',
        aggregateType: 'discount_request',
        aggregateId: request.id,
        payload: {
          discountRequestId: request.id,
          quoteId: request.quoteId,
          quoteRevisionId: requestCustomFields.quoteRevisionId,
          approvalRequestId,
          requestedById: request.requestedById,
          reasonCode: request.reasonCode,
          reasonNotes: request.reasonNotes,
          requestedDiscountPercent: Number(request.requestedDiscountPercent),
          winningProbabilityIfApproved: request.winningProbabilityIfApproved,
          previousStatus: request.status,
          status: 'PENDING',
          metadata: transitionMetadata(input, transitionLedgerId),
        },
      });
      return updated;
      });
    },

    async approveDiscountRequestFromApproval(ctx: EngineContext, discountRequestId: string, input: ApprovalTransitionInput) {
      const tenantId = actor(ctx).tenantId;
      return persistCpqTransition(ctx, {
        entity: 'drq',
        entityId: discountRequestId,
        action: 'APPROVE',
        idempotencyKey: input.idempotencyKey,
        correlationId: input.correlationId,
        source: 'approval-service',
        sourceEventId: input.sourceEventId,
        approvalRequestId: input.approvalRequestId,
        nextStatus: 'APPROVED',
      }, async (transitionLedgerId) => {
      const request = await transitionCpqEntity({
        tenantId,
        actorId: input.approvedById ?? actor(ctx).userId,
        entity: 'drq',
        entityId: discountRequestId,
        action: 'APPROVE',
        idempotencyKey: input.idempotencyKey,
        payload: {
          now: ctx.now,
          approvalRequestId: input.approvalRequestId,
          systemAuthority: 'approval-service',
        },
      }) as Awaited<ReturnType<typeof prisma.discountRequest.findFirst>>;
      if (!request) throw new NotFoundError('DiscountRequest', discountRequestId);
      const customFields = customFieldsOf(request.customFields);
      const quoteRevisionId = String(customFields.quoteRevisionId ?? '');
      const quote = await prisma.quote.findFirst({ where: { id: request.quoteId, tenantId } });
      if (!quote) throw new NotFoundError('Quote', request.quoteId);
      const revision = await prisma.quoteRevision.findFirst({
        where: { id: quoteRevisionId, tenantId, quoteId: quote.id },
      });
      if (!revision || revision.version !== quote.version) {
        throw new BusinessRuleError('DRQ quote revision is stale, superseded, or missing');
      }
      if (!request.approvalRequestId || request.approvalRequestId !== input.approvalRequestId ||
          !input.approvedById || [request.requestedById, quote.ownerId].includes(input.approvedById) ||
          quote.status !== 'PENDING_APPROVAL' || customFieldsOf(quote.pricingBreakdown).discountRequestId !== request.id) {
        throw new BusinessRuleError('Approval does not match the pending discount request and quote.');
      }
      const nextVersion = quote.version + 1;
      const repriced = await repriceDiscount(prisma, tenantId, quote, request.requestedDiscountAmount.toString());
      const { approvedRequest, updatedQuote, createdRevision } = await prisma.$transaction(async tx => {
        const approvedRequest = await tx.discountRequest.update({
          where: { id: request.id, tenantId, status: 'PENDING', approvalRequestId: input.approvalRequestId },
          data: { status: 'APPROVED', approvedById: input.approvedById, approvedAt: ctx.now },
        });
        const updatedQuote = await tx.quote.update({
          where: { id: quote.id, tenantId, version: quote.version, status: 'PENDING_APPROVAL' },
          data: {
            ...repriced, status: 'DRAFT', version: nextVersion,
            pricingBreakdown: { ...repriced.pricingBreakdown, appliedDiscountRequestId: request.id,
              discountRequestId: null, reason: request.reasonNotes ?? request.reasonCode,
              renderedPackageInvalidatedAt: ctx.now.toISOString() },
          },
        });
        await replaceQuoteLines(tx, updatedQuote);
        const createdRevision = await tx.quoteRevision.create({ data: {
          tenantId, quoteId: quote.id, version: nextVersion, reason: 'discount_request.approved',
          status: updatedQuote.status, snapshot: jsonSafe({ ...updatedQuote, discountRequestId: request.id,
            approvalRequestId: input.approvalRequestId }), createdById: input.approvedById,
        } });
        return { approvedRequest, updatedQuote, createdRevision };
      });
      await emitCommercialEvent(ctx, {
        type: 'drq.approved',
        aggregateType: 'discount_request',
        aggregateId: request.id,
        payload: {
          discountRequestId: request.id,
          quoteId: quote.id,
          approvalRequestId: input.approvalRequestId,
          requestedDiscountPercent: Number(request.requestedDiscountPercent),
          metadata: transitionMetadata({ ...input, source: 'approval-service' }, transitionLedgerId),
        },
      });

      await emitCommercialEvent(ctx, {
        type: 'quote.revision_created',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          quoteId: quote.id,
          quoteRevisionId: createdRevision.id,
          version: nextVersion,
          discountRequestId: request.id,
          metadata: transitionMetadata({ ...input, source: 'approval-service' }, transitionLedgerId),
        },
      });
      await emitCommercialEvent(ctx, {
        type: 'quote.revised_from_drq',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          quoteId: quote.id,
          version: nextVersion,
          discountRequestId: request.id,
          metadata: transitionMetadata({ ...input, source: 'approval-service' }, transitionLedgerId),
        },
      });
      return { discountRequest: approvedRequest, quote: updatedQuote, revision: createdRevision };
      });
    },

    async rejectDiscountRequestFromApproval(ctx: EngineContext, discountRequestId: string, input: ApprovalTransitionInput) {
      const tenantId = actor(ctx).tenantId;
      const reason = input.rejectionReason ?? 'Rejected by approval workflow';
      return persistCpqTransition(ctx, {
        entity: 'drq',
        entityId: discountRequestId,
        action: 'REJECT',
        idempotencyKey: input.idempotencyKey,
        correlationId: input.correlationId,
        source: 'approval-service',
        sourceEventId: input.sourceEventId,
        approvalRequestId: input.approvalRequestId,
        nextStatus: 'REJECTED',
      }, async (transitionLedgerId) => {
      const request = await transitionCpqEntity({
        tenantId,
        actorId: input.rejectedById ?? actor(ctx).userId,
        entity: 'drq',
        entityId: discountRequestId,
        action: 'REJECT',
        idempotencyKey: input.idempotencyKey,
        payload: {
          now: ctx.now,
          approvalRequestId: input.approvalRequestId,
          rejectionReason: reason,
          systemAuthority: 'approval-service',
        },
      }) as Awaited<ReturnType<typeof prisma.discountRequest.findFirst>>;
      if (!request) throw new NotFoundError('DiscountRequest', discountRequestId);
      if (!request.approvalRequestId || request.approvalRequestId !== input.approvalRequestId) {
        throw new BusinessRuleError('Rejection does not match the pending discount request.');
      }
      const updated = await prisma.$transaction(async tx => {
        await tx.quote.update({
          where: { id: request.quoteId, tenantId, status: 'PENDING_APPROVAL',
            pricingBreakdown: { path: ['discountRequestId'], equals: request.id } },
          data: { status: 'DRAFT', approvalStatus: null, approvalRequired: true },
        });
        return tx.discountRequest.update({
          where: { id: request.id, tenantId, status: 'PENDING' },
          data: {
            status: 'REJECTED',
            rejectedById: input.rejectedById ?? actor(ctx).userId,
            rejectedAt: ctx.now,
            rejectionReason: reason,
          },
        });
      });
      await emitCommercialEvent(ctx, {
        type: 'drq.rejected',
        aggregateType: 'discount_request',
        aggregateId: request.id,
        payload: {
          discountRequestId: request.id,
          quoteId: request.quoteId,
          approvalRequestId: input.approvalRequestId,
          reason,
          metadata: transitionMetadata({ ...input, source: 'approval-service' }, transitionLedgerId),
        },
      });
      return updated;
      });
    },

    async listQuotes(ctx: EngineContext, query: QuoteListQuery, owners?: string[]) {
      const tenantId = actor(ctx).tenantId;
      return quotes.listQuotes(
        tenantId,
        {
          dealId: query.dealId,
          accountId: query.accountId,
          contactId: query.contactId,
          ownerId: query.ownerId,
          owners,
          status: query.status,
        },
        { page: query.page, limit: query.limit, sortDir: query.sortDir }
      );
    },

    async createQuote(ctx: EngineContext, data: CreateQuoteInput & {
      serviceTicketId?: string; coverageRevision?:string; deskSource?: import('../services/service-estimates.js').DeskSource;
    }) {
      const tenantId = actor(ctx).tenantId;
      // Standalone builder quotes are allowed for normal API users — a quote no
      // longer has to originate from an RFQ. When the caller doesn't supply
      // approval-path metadata we resolve a DEFAULT approval policy instead of
      // hard-failing, so governance still applies without blocking the builder.
      // The RFQ-origination path (below) stays fully intact when `rfqId` is set.
      const customFields: Record<string, unknown> = { ...customFieldsOf(data.customFields) };
      if (!hasApprovalPathMetadata(customFields)) {
        customFields.approvalPolicyId = DEFAULT_CPQ_APPROVAL_POLICY_ID;
      }
      if (!hasText(data.dealId) || !hasText(data.accountId) || !hasText(data.ownerId)) {
        throw new BusinessRuleError('Quote creation requires dealId, accountId, tenantId, and actorId');
      }
      if (!Array.isArray(data.items) || data.items.length === 0) {
        throw new BusinessRuleError('Quote creation requires at least one line item');
      }
      let sourceRfqUpdatedAt: Date | undefined;
      if (data.rfqId) {
        const rfq = await prisma.rFQ.findFirst({ where: { id: data.rfqId, tenantId, deletedAt: null } });
        sourceRfqUpdatedAt = rfq?.updatedAt;
        if (!rfq) throw new NotFoundError('RFQ', data.rfqId);
        if (!RFQ_CONVERTIBLE_STATUSES.has(String(rfq.status))) {
          throw new BusinessRuleError(`RFQ must be reviewed/responded before quote creation (current: ${rfq.status})`);
        }
        if (rfq.dealId !== data.dealId || rfq.accountId !== data.accountId) {
          throw new BusinessRuleError('Quote commercial anchors must match the source RFQ');
        }
      }
      // Price Books (feature 1): threaded when supplied on the create payload.
      const priceBookId = data.priceBookId ?? null;
      const legalEntityId = data.legalEntityId ??
        (typeof customFields.legalEntityId === 'string' ? customFields.legalEntityId : undefined);
      if (legalEntityId) customFields.legalEntityId = legalEntityId;
      checkDocumentCurrency(data.currency);
      const pricing = await pricingEngine.calculate({
        tenantId, legalEntityId,
        dealId: data.dealId,
        accountId: data.accountId,
        currency: data.currency,
        paymentTerms: data.paymentTerms,
        appliedPromos: data.appliedPromos,
        items: data.items,
        priceBookId,
      });

      if (pricing.approvalRequired && !data.discountRequest) {
        throw new ValidationError('Discount request is required', {
          fieldErrors: {
            discountRequest: [
              'A prevalidated discount reason and winning probability are required when CPQ flags approval.',
            ],
          },
          formErrors: [],
        });
      }

      const quote = await quotes.createQuote(
        tenantId,
        { ...data, priceBookId, customFields, requestedById: actor(ctx).userId, sourceRfqUpdatedAt },
        pricing
      );
      const discountRequest =
        pricing.approvalRequired && data.discountRequest &&
          proposedDiscount(quote, data.discountRequest.requestedDiscountPercent).increasesDiscount
          ? await discountRequests.createDiscountRequest(
              tenantId,
              {
                quoteId: quote.id,
                requestedById: data.ownerId,
                ...data.discountRequest,
                quoteRevisionId: (await prisma.quoteRevision.findFirst({
                  where: { tenantId, quoteId: quote.id },
                  orderBy: { version: 'desc' },
                }))?.id ?? '',
              },
              actor(ctx).userId
            )
          : null;

      await emitCommercialEvent(ctx, {
        type: 'quote.created',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          quoteId: quote.id,
          quoteNumber: quote.quoteNumber,
          accountId: quote.accountId,
          contactId: quote.contactId,
          dealId: quote.dealId,
          status: quote.status,
          total: Number(quote.total.toFixed(precision(quote.currency))),
          currency: quote.currency,
          approvalRequired: quote.approvalRequired,
          discountRequestId: discountRequest ? (discountRequest as { id?: string }).id : undefined,
        },
      });

      const snapshot = customFieldsOf(quote.pricingBreakdown);
      return { quote, discountRequest, pricing: {
        ...pricing, approvalRequired: quote.approvalRequired,
        approvalReasons: snapshot.approvalReasons ?? pricing.approvalReasons,
        requiredApprovalLevel: quote.requiredApprovalLevel,
        requiredApprovers: snapshot.requiredApprovers, policyVersion: snapshot.policyVersion,
      } };
    },

    async getQuote(ctx: EngineContext, id: string) {
      const tenantId = actor(ctx).tenantId;
      const quote = await quotes.getQuoteById(tenantId, id);
      const issuer = await resolveIssuer(prisma, tenantId, quote.customFields);
      return { ...quote, companyName: issuer.legalName, taxRegistrationNo: issuer.taxRegistrationNo };
    },

    async listArchivedQuotes(ctx: EngineContext, query: QuoteListQuery, owners?: string[]) {
      const tenantId = actor(ctx).tenantId;
      return quotes.listArchivedQuotes(
        tenantId,
        {
          dealId: query.dealId,
          accountId: query.accountId,
          contactId: query.contactId,
          ownerId: query.ownerId,
          owners,
          status: query.status,
        },
        { page: query.page, limit: query.limit, sortDir: query.sortDir }
      );
    },

    async restoreQuote(ctx: EngineContext, id: string) {
      const quote = await quotes.restoreQuote(actor(ctx).tenantId, id);
      await emitCommercialEvent(ctx, {
        type: 'quote.restored',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          quoteId: quote.id,
          quoteNumber: quote.quoteNumber,
          accountId: quote.accountId,
          contactId: quote.contactId,
          dealId: quote.dealId,
          status: quote.status,
        },
      });
      return quote;
    },

    /**
     * Supersede a quote (archive it, mark SUPERSEDED, link the replacement).
     * Additive terminal transition used when a newer revision/version replaces
     * an existing quote.
     */
    async supersedeQuote(ctx: EngineContext, id: string, supersededById?: string | null) {
      const quote = await quotes.supersedeQuote(actor(ctx).tenantId, id, supersededById);
      await emitCommercialEvent(ctx, {
        type: 'quote.superseded',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          quoteId: quote.id,
          quoteNumber: quote.quoteNumber,
          accountId: quote.accountId,
          contactId: quote.contactId,
          dealId: quote.dealId,
          status: quote.status,
          supersededById: supersededById ?? null,
        },
      });
      return quote;
    },

    /**
     * View-tracking entry point (called by portal-service when a shared quote
     * link is opened). Idempotent SENT → VIEWED; emits `quote.viewed` only when
     * the status actually flips so downstream timelines aren't spammed by
     * repeated portal opens.
     */
    async markQuoteViewed(ctx: EngineContext, id: string) {
      const tenantId = actor(ctx).tenantId;
      const before = await quotes.getQuoteById(tenantId, id);
      const quote = await quotes.markQuoteViewed(tenantId, id);
      if (before.status === 'SENT' && quote.status === 'VIEWED') {
        await emitCommercialEvent(ctx, {
          type: 'quote.viewed',
          aggregateType: 'quote',
          aggregateId: quote.id,
          payload: {
            quoteId: quote.id,
            quoteNumber: quote.quoteNumber,
            accountId: quote.accountId,
            contactId: quote.contactId,
            dealId: quote.dealId,
            status: quote.status,
            viewedAt: quote.viewedAt?.toISOString() ?? null,
          },
        });
      }
      return quote;
    },

    async updateQuote(ctx: EngineContext, id: string, data: UpdateQuoteInput) {
      const tenantId = actor(ctx).tenantId;
      const quote = await quotes.updateQuote(tenantId, id, data, actor(ctx).userId);
      await emitCommercialEvent(ctx, {
        type: 'quote.updated',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          quoteId: quote.id,
          quoteNumber: quote.quoteNumber,
          accountId: quote.accountId,
          contactId: quote.contactId,
          dealId: quote.dealId,
          status: quote.status,
          total: Number(quote.total.toFixed(precision(quote.currency))),
          currency: quote.currency,
        },
      });
      if (quote.status === 'PENDING_APPROVAL') {
        const requestId = customFieldsOf(quote.pricingBreakdown).approvalRequestId;
        return {
          requiresApproval: true as const, quote,
          approval: { required: true, requestId: typeof requestId === 'string' ? requestId : undefined },
          message: requestId ? 'Repriced quote saved and submitted for approval.' :
            'Repriced quote saved and blocked. Check the approval policy and retry submission.',
        };
      }
      return {
        requiresApproval: false as const,
        quote,
      };
    },

    async sendQuote(ctx: EngineContext, id: string, meta: CpqTransitionMeta = {}) {
      return persistCpqTransition(ctx, {
        entity: 'quote',
        entityId: id,
        action: 'SEND_TO_CUSTOMER',
        ...meta,
      }, async (transitionLedgerId) => {
        const source = await transitionCpqEntity({
          tenantId: actor(ctx).tenantId,
          actorId: actor(ctx).userId,
          entity: 'quote',
          entityId: id,
          action: 'SEND_TO_CUSTOMER',
          idempotencyKey: meta.idempotencyKey,
          payload: { now: ctx.now },
        }) as { version: number; packageId: string };
        if (meta.approvedQuoteVersion != null && source.version !== meta.approvedQuoteVersion) {
          throw new BusinessRuleError('The approved quote has changed.');
        }
        const quote = await quotes.sendQuote(actor(ctx).tenantId, id, source.version, source.packageId);
        await emitCommercialEvent(ctx, {
          type: 'quote.sent',
          aggregateType: 'quote',
          aggregateId: quote.id,
          payload: {
            quoteId: quote.id,
            quoteVersion: source.version,
            documentId: source.packageId,
            totalExact: quote.total.toFixed(precision(quote.currency)),
            quoteNumber: quote.quoteNumber,
            accountId: quote.accountId,
            contactId: quote.contactId,
            dealId: quote.dealId,
            status: quote.status,
            total: Number(quote.total.toFixed(precision(quote.currency))),
            currency: quote.currency,
            metadata: transitionMetadata(meta, transitionLedgerId),
          },
        });
        return quote;
      });
    },

    async expireQuote(ctx: EngineContext, id: string, meta: CpqTransitionMeta & { force?: boolean; reason?: string } = {}) {
      const idempotencyKey = meta.idempotencyKey ?? `quote-expire:${id}:${expiryBucket(ctx.now)}`;
      return persistCpqTransition(ctx, {
        entity: 'quote',
        entityId: id,
        action: 'EXPIRE',
        nextStatus: 'EXPIRED',
        idempotencyKey,
        correlationId: meta.correlationId ?? ctx.audit.correlationId,
        source: meta.source ?? ctx.audit.source ?? 'quote-expiry',
        sourceEventId: meta.sourceEventId,
        approvalRequestId: meta.approvalRequestId,
      }, async (transitionLedgerId) => {
        const quote = await transitionCpqEntity({
          tenantId: actor(ctx).tenantId,
          actorId: actor(ctx).userId,
          entity: 'quote',
          entityId: id,
          action: 'EXPIRE',
          idempotencyKey,
          payload: {
            now: ctx.now,
            reason: meta.reason ?? 'validity expired',
            force: meta.force,
            systemAuthority: actor(ctx).userId === 'system' ? 'quote-expiry' : undefined,
          },
        }) as Awaited<ReturnType<typeof prisma.quote.findFirst>>;
        if (!quote) throw new NotFoundError('Quote', id);
        const updated = await prisma.quote.update({
          where: { id: quote.id, tenantId: actor(ctx).tenantId, version: quote.version, status: quote.status },
          data: {
            status: 'EXPIRED',
            // Archive-on-terminal: expired quotes leave the hot list.
            archivedAt: ctx.now,
            version: { increment: 1 },
          },
        });
        await prisma.quoteRevision.create({
          data: {
            tenantId: actor(ctx).tenantId,
            quoteId: quote.id,
            version: Number(quote.version ?? 1) + 1,
            reason: 'quote.expired',
            status: 'EXPIRED',
            snapshot: quoteRevisionSnapshot(quote as unknown as Record<string, unknown>, {
              status: 'EXPIRED',
              expiredAt: ctx.now.toISOString(),
              reason: meta.reason ?? 'validity expired',
              version: Number(quote.version ?? 1) + 1,
            }),
            createdById: actor(ctx).userId,
          },
        }).catch((err: unknown) => {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return undefined;
          throw err;
        });
        await emitCommercialEvent(ctx, {
          type: 'quote.expired',
          aggregateType: 'quote',
          aggregateId: quote.id,
          payload: {
            quoteId: quote.id,
            quoteNumber: quote.quoteNumber,
            accountId: quote.accountId,
            contactId: quote.contactId,
            dealId: quote.dealId,
            previousStatus: quote.status,
            status: 'EXPIRED',
            reason: meta.reason ?? 'validity expired',
            metadata: transitionMetadata({ ...meta, idempotencyKey }, transitionLedgerId),
          },
        });
        return updated;
      });
    },

    async expireQuotes(ctx: EngineContext, input: { tenantId?: string; limit?: number } = {}) {
      const tenantId = input.tenantId ?? actor(ctx).tenantId;
      const candidates = await prisma.quote.findMany({
        where: {
          tenantId,
          status: { in: ['APPROVED', 'SENT', 'VIEWED'] },
          OR: [
            { expiresAt: { lt: ctx.now } },
            { validUntil: { lt: ctx.now } },
          ],
        },
        take: input.limit ?? 100,
        orderBy: { expiresAt: 'asc' },
      });
      const results: Array<{ quoteId: string; transitionLedgerId?: string }> = [];
      const failures: Array<{ quoteId: string; message: string }> = [];
      const skipped: Array<{ quoteId: string; reason: string }> = [];
      for (const quote of candidates) {
        try {
          // Keep status, revision, transition ledger and event in one commit.
          const result = await prisma.$transaction(async tx => {
            const commands = createCommercialRecordsUseCase({ ...deps, prisma: tx as FinancePrisma });
            return commands.expireQuote(ctx, quote.id, {
              idempotencyKey: 'quote-expire:' + quote.id + ':' + quote.version,
              correlationId: ctx.audit.correlationId ?? ctx.audit.requestId,
              source: 'quote-expiry-job',
              reason: 'validity expired',
            });
          }) as Record<string, unknown>;
          results.push({ quoteId: quote.id, transitionLedgerId: result.transitionLedgerId as string | undefined });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes('already') || message.includes('final status')) {
            skipped.push({ quoteId: quote.id, reason: message });
          } else {
            failures.push({ quoteId: quote.id, message });
          }
        }
      }
      return {
        expiredCount: results.length,
        skippedCount: skipped.length,
        failedCount: failures.length,
        results,
        skipped,
        failures,
      };
    },

    async reconcileStuckCpqTransitions(
      ctx: EngineContext,
      // tenantId is required. An omitted tenant used to drop the filter entirely
      // (`...(input.tenantId ? ... : {})`), which reconciled every tenant's stuck
      // transitions and wrote to them; the type is the guard against it coming back.
      input: { tenantId: string; olderThanMinutes: number; limit?: number }
    ) {
      const ledger = cpqTransitionLedger(prisma);
      if (!ledger?.findMany) {
        return { recoveredCount: 0, recovered: [] as Array<{ id: string }> };
      }
      const cutoff = new Date(ctx.now.getTime() - input.olderThanMinutes * 60 * 1000);
      const rows = await ledger.findMany({
        where: {
          tenantId: input.tenantId,
          status: 'STARTED',
          createdAt: { lt: cutoff },
        },
        take: input.limit ?? 100,
        orderBy: { createdAt: 'asc' },
      });
      const recovered: Array<{ id: string }> = [];
      for (const row of rows) {
        await ledger.update({
          where: { id: row.id },
          data: {
            status: 'FAILED',
            error: jsonSafe({
              code: 'TRANSITION_TIMEOUT',
              message: 'Transition remained STARTED beyond recovery threshold.',
              cutoff: cutoff.toISOString(),
            }),
          },
        });
        recovered.push({ id: row.id });
      }
      return { recoveredCount: recovered.length, recovered };
    },

    async acceptQuote(ctx: EngineContext, id: string, meta: CpqTransitionMeta = {}) {
      return persistCpqTransition(ctx, {
        entity: 'quote',
        entityId: id,
        action: 'ACCEPT',
        nextStatus: 'ACCEPTED',
        idempotencyKey: meta.idempotencyKey ?? ctx.audit.requestId,
        correlationId: meta.correlationId ?? ctx.audit.correlationId,
        source: meta.source ?? ctx.audit.source,
        sourceEventId: meta.sourceEventId,
        approvalRequestId: meta.approvalRequestId,
      }, async (transitionLedgerId) => {
        await transitionCpqEntity({
          tenantId: actor(ctx).tenantId,
          actorId: actor(ctx).userId,
          entity: 'quote',
          entityId: id,
          action: 'ACCEPT',
          idempotencyKey: meta.idempotencyKey ?? ctx.audit.requestId,
          payload: { now: ctx.now },
        });
        return quotes.acceptQuote(actor(ctx).tenantId, id, meta.expectedQuoteVersion, (tx, quote) =>
          emitAcceptedQuote(tx, ctx, quote, { ...meta, idempotencyKey: meta.idempotencyKey ?? ctx.audit.requestId }, transitionLedgerId));
      });
    },

    async rejectQuote(ctx: EngineContext, id: string, reason: string, meta: CpqTransitionMeta = {}) {
      return persistCpqTransition(ctx, {
        entity: 'quote',
        entityId: id,
        action: 'REJECT',
        nextStatus: 'REJECTED',
        idempotencyKey: meta.idempotencyKey ?? ctx.audit.requestId,
        correlationId: meta.correlationId ?? ctx.audit.correlationId,
        source: meta.source ?? ctx.audit.source,
        sourceEventId: meta.sourceEventId,
        approvalRequestId: meta.approvalRequestId,
      }, async (transitionLedgerId) => {
        await transitionCpqEntity({
          tenantId: actor(ctx).tenantId,
          actorId: actor(ctx).userId,
          entity: 'quote',
          entityId: id,
          action: 'REJECT',
          idempotencyKey: meta.idempotencyKey ?? ctx.audit.requestId,
          payload: { now: ctx.now, rejectionReason: reason, customerRejection: true },
        });
        const quote = await quotes.rejectQuote(actor(ctx).tenantId, id, reason, meta.expectedQuoteVersion);
        await emitCommercialEvent(ctx, {
          type: 'quote.rejected',
          aggregateType: 'quote',
          aggregateId: quote.id,
          payload: {
            quoteId: quote.id,
            quoteNumber: quote.quoteNumber,
            accountId: quote.accountId,
            contactId: quote.contactId,
            dealId: quote.dealId,
            status: quote.status,
            total: Number(quote.total.toFixed(precision(quote.currency))),
            currency: quote.currency,
            reason,
            metadata: transitionMetadata({ ...meta, idempotencyKey: meta.idempotencyKey ?? ctx.audit.requestId }, transitionLedgerId),
          },
        });
        return quote;
      });
    },

    async duplicateQuote(ctx: EngineContext, id: string) {
      const quote = await quotes.duplicateQuote(actor(ctx).tenantId, id);
      await emitCommercialEvent(ctx, {
        type: 'quote.duplicated',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          quoteId: quote.id,
          quoteNumber: quote.quoteNumber,
          accountId: quote.accountId,
          contactId: quote.contactId,
          dealId: quote.dealId,
          status: quote.status,
          sourceQuoteId: id,
        },
      });
      return quote;
    },

    async voidQuote(ctx: EngineContext, id: string, reason: string, meta: CpqTransitionMeta = {}) {
      return persistCpqTransition(ctx, {
        entity: 'quote',
        entityId: id,
        action: 'VOID',
        nextStatus: 'VOID',
        idempotencyKey: meta.idempotencyKey ?? ctx.audit.requestId,
        correlationId: meta.correlationId ?? ctx.audit.correlationId,
        source: meta.source ?? ctx.audit.source,
        sourceEventId: meta.sourceEventId,
        approvalRequestId: meta.approvalRequestId,
      }, async (transitionLedgerId) => {
        await transitionCpqEntity({
          tenantId: actor(ctx).tenantId,
          actorId: actor(ctx).userId,
          entity: 'quote',
          entityId: id,
          action: 'VOID',
          idempotencyKey: meta.idempotencyKey ?? ctx.audit.requestId,
          payload: { now: ctx.now, reason },
        });
        const quote = await quotes.voidQuote(actor(ctx).tenantId, id, reason);
        await emitCommercialEvent(ctx, {
          type: 'quote.voided',
          aggregateType: 'quote',
          aggregateId: quote.id,
          payload: {
            quoteId: quote.id,
            quoteNumber: quote.quoteNumber,
            accountId: quote.accountId,
            contactId: quote.contactId,
            dealId: quote.dealId,
            status: quote.status,
            reason,
            metadata: transitionMetadata({ ...meta, idempotencyKey: meta.idempotencyKey ?? ctx.audit.requestId }, transitionLedgerId),
          },
        });
        return quote;
      });
    },

    async listDealQuotes(ctx: EngineContext, dealId: string, pagination: { page: number; limit: number; sortDir: 'asc' | 'desc' }, owners?: string[]) {
      return quotes.listQuotes(actor(ctx).tenantId, { dealId, owners }, pagination);
    },

    reasonOptions() {
      return discountRequests.reasonOptions();
    },

    async listDiscountRequests(ctx: EngineContext, query: DiscountRequestListQuery, owners?: string[]) {
      const q = query;
      return discountRequests.listDiscountRequests(
        actor(ctx).tenantId,
        { owners, quoteId: q.quoteId, requestedById: q.requestedById, status: q.status },
        { page: q.page, limit: q.limit, sortDir: q.sortDir }
      );
    },

    async createDiscountRequest(ctx: EngineContext, data: CreateDiscountRequestInput) {
      if (!hasText(data.quoteRevisionId)) {
        throw new ValidationError('Invalid discount request', {
          fieldErrors: { quoteRevisionId: ['Discount requests must reference the quote revision being discounted.'] },
          formErrors: [],
        });
      }
      const revision = await prisma.quoteRevision.findFirst({
        where: { id: data.quoteRevisionId, tenantId: actor(ctx).tenantId, quoteId: data.quoteId },
      });
      if (!revision) throw new NotFoundError('QuoteRevision', data.quoteRevisionId);
      // Persist `quoteRevisionId` inside customFields so the CPQ approval callbacks
      // (approve/reject) — which read it from customFields when no payload override
      // is present — can resolve the revision. Without this the approve-callback
      // throws "DRQ transition requires quoteRevisionId" and the DRQ sits PENDING
      // forever, so the whole discount-approval loop never completes.
      const drqCustomFields = {
        ...customFieldsOf(data.customFields),
        quoteRevisionId: data.quoteRevisionId,
      };
      const created = await discountRequests.createDiscountRequest(
        actor(ctx).tenantId,
        { ...data, customFields: drqCustomFields } as CreateDiscountRequestInput,
        actor(ctx).userId
      );
      await emitCommercialEvent(ctx, {
        type: 'quote.discount_request.created',
        aggregateType: 'discount_request',
        aggregateId: created.id,
        payload: {
          discountRequestId: created.id,
          quoteId: created.quoteId,
          requestedById: created.requestedById,
          status: created.status,
          reasonCode: created.reasonCode,
          requestedDiscountPercent: Number(created.requestedDiscountPercent),
          winningProbabilityIfApproved: created.winningProbabilityIfApproved,
        },
      });
      // Fold create-and-submit: the DRQ service already POSTs the approval-service
      // request (module 'quote.discount_request', recordId = drq.id) and stores the
      // returned approvalRequestId. Run SUBMIT_FOR_APPROVAL so the DRQ is formally
      // recorded in the CPQ transition ledger and `drq.requested` is emitted, which
      // actually originates the approval loop. Fail-open: if approval-service was
      // unreachable (no approvalRequestId) or the submit transition can't record
      // (e.g. the revision was superseded by the version bump on create), leave the
      // DRQ PENDING with its state intact — never crash the create.
      if (hasText(created.approvalRequestId)) {
        try {
          await this.submitDiscountRequestForApproval(ctx, created.id, {
            approvalRequestId: created.approvalRequestId ?? undefined,
            idempotencyKey: `drq-submit:${created.id}`,
            correlationId: ctx.audit.correlationId,
          });
        } catch {
          // Fail-open: DRQ remains PENDING with its approval-service request intact.
        }
      }
      return created;
    },

    async listRfqs(ctx: EngineContext, filters: { accountId?: string; contactId?: string; dealId?: string } = {}, owners?: string[]) {
      return prisma.rFQ.findMany({
        where: {
          tenantId: actor(ctx).tenantId, deletedAt: null,
          ...(owners && { ownerId: { in: owners } }),
          accountId: filters.accountId, contactId: filters.contactId, dealId: filters.dealId,
        },
        orderBy: { createdAt: 'desc' },
      });
    },

    async createRfq(ctx: EngineContext, data: RfqInput) {
      const tenantId = actor(ctx).tenantId;
      if (!hasText(tenantId) || !hasText(actor(ctx).userId)) {
        throw new BusinessRuleError('RFQ creation requires tenantId and actorId');
      }
      assertRfqCreateAuthority(data);
      // BL-04: allocate the RFQ number and insert atomically so a failed insert
      // never burns a number and concurrent creates never collide.
      const rfq = await prisma.$transaction(async (tx) => {
        const rfqNumber = await generateRfqNumber(tx, tenantId);
        return tx.rFQ.create({
          data: {
            tenantId,
            rfqNumber,
            title: data.title,
            dealId: data.dealId,
            accountId: data.accountId,
            contactId: data.contactId,
            ownerId: actor(ctx).userId,
            currency: data.currency ?? 'USD',
            requiredByDate: data.requiredByDate,
            lineItems: (data.lineItems ?? []) as Prisma.InputJsonValue,
            internalNotes: data.internalNotes,
          },
        });
      });
      await emitCommercialEvent(ctx, {
        type: 'rfq.created',
        aggregateType: 'rfq',
        aggregateId: rfq.id,
        payload: {
          rfqId: rfq.id,
          rfqNumber: rfq.rfqNumber,
          accountId: rfq.accountId,
          contactId: rfq.contactId,
          dealId: rfq.dealId,
          status: rfq.status,
          currency: rfq.currency,
        },
      });
      return rfq;
    },

    async getRfq(ctx: EngineContext, id: string) {
      const row = await prisma.rFQ.findFirst({ where: { id, tenantId: actor(ctx).tenantId, deletedAt: null } });
      if (!row) throw new NotFoundError('RFQ', id);
      return row;
    },

    // Only DRAFT RFQs are editable; line items are re-validated via the same
    // normalization used at create so an edit can't strip a valid RFQ to zero
    // usable lines. Additive PATCH — omitted fields are left untouched.
    async updateRfq(ctx: EngineContext, id: string, data: Partial<RfqInput>) {
      const tenantId = actor(ctx).tenantId;
      const existing = await prisma.rFQ.findFirst({ where: { id, tenantId, deletedAt: null } });
      if (!existing) throw new NotFoundError('RFQ', id);
      if (String(existing.status) !== 'DRAFT') {
        throw new BusinessRuleError(`RFQ can only be edited while in DRAFT (current: ${existing.status})`);
      }
      if (data.lineItems !== undefined && normalizedCommercialLines(data.lineItems).length === 0) {
        fieldErrors({ lineItems: ['RFQ update requires at least one normalized line item.'] });
      }
      const updated = await prisma.rFQ.update({
        where: { id: existing.id, tenantId, status: 'DRAFT', updatedAt: existing.updatedAt, deletedAt: null },
        data: {
          title: data.title ?? undefined,
          dealId: data.dealId ?? undefined,
          accountId: data.accountId ?? undefined,
          contactId: data.contactId ?? undefined,
          currency: data.currency ?? undefined,
          requiredByDate: data.requiredByDate ?? undefined,
          lineItems: data.lineItems !== undefined ? (data.lineItems as Prisma.InputJsonValue) : undefined,
          internalNotes: data.internalNotes ?? undefined,
        },
      });
      await emitCommercialEvent(ctx, {
        type: 'rfq.updated',
        aggregateType: 'rfq',
        aggregateId: updated.id,
        payload: {
          rfqId: updated.id,
          rfqNumber: updated.rfqNumber,
          accountId: updated.accountId,
          contactId: updated.contactId,
          dealId: updated.dealId,
          status: updated.status,
          currency: updated.currency,
        },
      });
      return updated;
    },

    // Soft-delete for consistency with other modules (DealRoom etc.): set
    // `deletedAt` and filter it out of reads. Converted RFQs are preserved as an
    // audit trail and cannot be deleted.
    async deleteRfq(ctx: EngineContext, id: string) {
      const tenantId = actor(ctx).tenantId;
      const existing = await prisma.rFQ.findFirst({ where: { id, tenantId, deletedAt: null } });
      if (!existing) throw new NotFoundError('RFQ', id);
      if (String(existing.status) === 'CONVERTED') {
        throw new BusinessRuleError('Converted RFQs cannot be deleted');
      }
      const updated = await prisma.rFQ.update({
        where: { id: existing.id, tenantId, deletedAt: null, status: existing.status, updatedAt: existing.updatedAt },
        data: { deletedAt: ctx.now },
      });
      await emitCommercialEvent(ctx, {
        type: 'rfq.deleted',
        aggregateType: 'rfq',
        aggregateId: updated.id,
        payload: {
          rfqId: updated.id,
          rfqNumber: updated.rfqNumber,
          accountId: updated.accountId,
          dealId: updated.dealId,
          status: updated.status,
        },
      });
      return { id: updated.id, deleted: true };
    },

    async submitRfqForReview(ctx: EngineContext, id: string, meta: CpqTransitionMeta = {}) {
      return transitionRfq(ctx, id, 'SUBMIT_FOR_REVIEW', 'SENT', 'rfq.submitted_for_review', meta);
    },

    async sendRfq(ctx: EngineContext, id: string, meta: CpqTransitionMeta = {}) {
      return this.submitRfqForReview(ctx, id, meta);
    },

    async startRfqReview(ctx: EngineContext, id: string, meta: CpqTransitionMeta = {}) {
      return transitionRfq(ctx, id, 'START_REVIEW', 'REVIEWING', 'rfq.review_started', meta);
    },

    async returnRfqForChanges(ctx: EngineContext, id: string, reason: string, meta: CpqTransitionMeta = {}) {
      return transitionRfq(ctx, id, 'RETURN_FOR_CHANGES', 'DRAFT', 'rfq.returned', meta, { reason });
    },

    async markRfqReadyForQuote(ctx: EngineContext, id: string, meta: CpqTransitionMeta = {}) {
      return transitionRfq(ctx, id, 'MARK_READY_FOR_QUOTE', 'RESPONDED', 'rfq.ready_for_quote', meta);
    },

    async recordRfqResponse(ctx: EngineContext, id: string, response: Record<string, unknown>, meta: CpqTransitionMeta = {}) {
      return transitionRfq(ctx, id, 'RECORD_RESPONSE', 'RESPONDED', 'rfq.responded', meta, { response });
    },

    async cancelRfq(ctx: EngineContext, id: string, reason: string, meta: CpqTransitionMeta = {}) {
      return transitionRfq(ctx, id, 'CANCEL', 'CANCELLED', 'rfq.cancelled', meta, { reason });
    },

    async convertRfq(ctx: EngineContext, id: string, meta: CpqTransitionMeta = {}) {
      const tenantId = actor(ctx).tenantId;
      return persistCpqTransition(ctx, {
        entity: 'rfq',
        entityId: id,
        action: 'CONVERT_TO_QUOTE',
        nextStatus: 'CONVERTED',
        ...meta,
      }, async (transitionLedgerId) => {
        const rfq = await transitionCpqEntity({
          tenantId,
          actorId: actor(ctx).userId,
          entity: 'rfq',
          entityId: id,
          action: 'CONVERT_TO_QUOTE',
          idempotencyKey: meta.idempotencyKey,
          payload: { now: ctx.now },
        }) as Awaited<ReturnType<typeof prisma.rFQ.findFirst>>;
        if (!rfq) throw new NotFoundError('RFQ', id);
        const dealId = rfq.dealId;
        const accountId = rfq.accountId;
        if (!dealId || !accountId) {
          throw new BusinessRuleError('RFQ must be linked to an account and deal before conversion');
        }

        const items = normalizeRfqLineItems(rfq.lineItems);

        const pricing = await pricingEngine.calculate({
          tenantId,
          dealId,
          accountId,
          currency: rfq.currency,
          items,
          appliedPromos: [],
        });
        const quote = await quotes.createQuote(
          tenantId,
          {
            rfqId: rfq.id,
            sourceRfqUpdatedAt: rfq.updatedAt,
            dealId,
            accountId,
            contactId: rfq.contactId ?? undefined,
            ownerId: rfq.ownerId,
            name: `Converted from ${rfq.rfqNumber}`,
            currency: rfq.currency,
            items,
            appliedPromos: [],
            customFields: { rfqId: rfq.id, approvalPolicyId: 'default-cpq-approval', source: 'rfq_conversion' },
          },
          pricing
        );

        await emitCommercialEvent(ctx, {
          type: 'rfq.converted_to_quote',
          aggregateType: 'rfq',
          aggregateId: rfq.id,
          payload: {
            rfqId: rfq.id,
            rfqNumber: rfq.rfqNumber,
            quoteId: quote.id,
            quoteNumber: quote.quoteNumber,
            accountId: rfq.accountId,
            contactId: rfq.contactId,
            dealId: rfq.dealId,
            total: Number(quote.total.toFixed(precision(quote.currency))),
            currency: quote.currency,
            metadata: transitionMetadata(meta, transitionLedgerId),
          },
        });
        await emitCommercialEvent(ctx, {
          type: 'quote.created_from_rfq',
          aggregateType: 'quote',
          aggregateId: quote.id,
          payload: {
            quoteId: quote.id,
            quoteNumber: quote.quoteNumber,
            rfqId: rfq.id,
            rfqNumber: rfq.rfqNumber,
            status: quote.status,
            accountId: rfq.accountId,
            contactId: rfq.contactId,
            dealId: rfq.dealId,
            total: Number(quote.total.toFixed(precision(quote.currency))),
            currency: quote.currency,
            metadata: transitionMetadata(meta, transitionLedgerId),
          },
        });

        return { rfqId: rfq.id, quoteId: quote.id, quoteNumber: quote.quoteNumber };
      });
    },

    async listOrders(ctx: EngineContext, query: OrderListQuery, owners?: string[]) {
      const q = query;
      const where: Prisma.SalesOrderWhereInput = {
        ...(owners && { ownerId: { in: owners } }),
        tenantId: actor(ctx).tenantId,
        accountId: q.accountId,
        contactId: q.contactId,
        dealId: q.dealId,
        quoteId: q.quoteId,
        status: q.status,
        // B1: filter to orders that have at least one fulfillment in the given
        // delivery status.
        ...(q.fulfillmentStatus
          ? { fulfillments: { some: { status: q.fulfillmentStatus as never } } }
          : {}),
      };
      const [total, rows] = await Promise.all([
        prisma.salesOrder.count({ where }),
        prisma.salesOrder.findMany({
          where,
          skip: (q.page - 1) * q.limit,
          take: q.limit,
          orderBy: [{ createdAt: q.sortDir }, { id: 'asc' }],
        }),
      ]);
      return toPaginatedResult(rows, total, q.page, q.limit);
    },

    async getOrder(ctx: EngineContext, id: string) {
      const row = await prisma.salesOrder.findFirst({
        where: { id, tenantId: actor(ctx).tenantId },
      });
      if (!row) throw new NotFoundError('SalesOrder', id);
      return row;
    },

    async createOrder(ctx: EngineContext, data: CreateOrderInput) {
      const tenantId = actor(ctx).tenantId;
      if (data.quoteId != null) {
        throw new BusinessRuleError('Quote-derived orders must be created through quote.CONVERT_TO_ORDER');
      }
      if (data.customFields?.remainderCancellation !== undefined) throw new BusinessRuleError('Reserved order audit field.');
      const sourceType = String(data.sourceType ?? data.customFields?.sourceType ?? 'MANUAL');
      if (sourceType !== 'MANUAL') {
        throw new BusinessRuleError('Manual order creation requires sourceType=MANUAL');
      }
      checkDocumentCurrency(data.currency);
      checkOrderAmounts(data);
      reconcileManualOrder(data);
      if (!['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED'].includes(data.status)) {
        throw new BusinessRuleError('New orders cannot start fulfilled, closed or cancelled.');
      }
      // BL-04: allocate the order number and insert atomically (race-free/gapless).
      const order = await withCreditGate(prisma, {
        tenantId, accountId: data.accountId, actorId: actor(ctx).userId,
        entityType: 'ORDER', currency: data.currency, amount: String(data.total),
      }, async tx => {
        const orderNumber = await generateOrderNumber(tx, tenantId);
        const created = await tx.salesOrder.create({
          data: {
            tenantId,
            accountId: data.accountId,
            contactId: data.contactId ?? null,
            dealId: data.dealId ?? null,
            quoteId: data.quoteId ?? null,
            ownerId: data.ownerId,
            orderNumber,
            name: data.name,
            status: data.status,
            currency: data.currency,
            subtotal: new Prisma.Decimal(data.subtotal),
            taxAmount: new Prisma.Decimal(data.taxAmount),
            discountAmount: new Prisma.Decimal(data.discountAmount),
            total: new Prisma.Decimal(data.total),
            orderedAt: data.orderedAt ? new Date(data.orderedAt) : null,
            expectedFulfillmentAt: data.expectedFulfillmentAt ? new Date(data.expectedFulfillmentAt) : null,
            lineItems: orderLines(data.lineItems),
            customFields: { ...data.customFields, sourceType: 'MANUAL' } as Prisma.InputJsonValue,
          },
        });
        if (created.status === 'CONFIRMED' || created.status === 'FULFILLED') {
          await processOrderMilestones(tx, tenantId, created.id, actor(ctx).userId,
            created.status === 'CONFIRMED' ? 'ON_ACCEPTANCE' : 'ON_DELIVERY', ctx.now);
        }
        return created;
      });

      await emitCommercialEvent(ctx, {
        type: 'order.created',
        aggregateType: 'order',
        aggregateId: order.id,
        payload: {
          draftInvoice: (await policyFor(prisma, order.tenantId)).draftInvoice,
          orderId: order.id,
          orderNumber: order.orderNumber,
          accountId: order.accountId,
          contactId: order.contactId,
          dealId: order.dealId,
          quoteId: order.quoteId,
          status: order.status,
          total: Number(order.total.toFixed(precision(order.currency))),
          currency: order.currency,
        },
      });

      return order;
    },

    /**
     * RR-H15 — edit a non-terminal order. Metadata (name / expected fulfillment
     * date / custom fields) is editable through FULFILLING; line items and money
     * are editable only while the order is still DRAFT/PENDING_APPROVAL (before
     * its lines are "posted" at CONFIRMED). Status may move one step forward
     * along the fulfillment lifecycle — cancellation goes through `cancelOrder`.
     */
    async updateOrder(ctx: EngineContext, id: string, data: UpdateOrderInput) {
      const tenantId = actor(ctx).tenantId;
      const order = await prisma.salesOrder.findFirst({ where: { id, tenantId } });
      if (!order) throw new NotFoundError('SalesOrder', id);
      const current = order.status as SalesOrderStatus;

      const wantsAmountEdit =
        data.lineItems !== undefined ||
        data.subtotal !== undefined ||
        data.taxAmount !== undefined ||
        data.discountAmount !== undefined ||
        data.total !== undefined;
      const wantsMetadataEdit =
        data.name !== undefined ||
        data.expectedFulfillmentAt !== undefined ||
        data.customFields !== undefined;

      if (ORDER_TERMINAL.has(current) && (wantsAmountEdit || wantsMetadataEdit)) {
        throw new BusinessRuleError(`Cannot edit a ${current} order; use a new order instead`);
      }
      if (wantsAmountEdit && !ORDER_AMOUNT_EDITABLE.has(current)) {
        throw new BusinessRuleError(
          `Order lines/amounts are posted and immutable in status ${current}; cancel and re-create to change them`
        );
      }

      if (wantsAmountEdit || data.status === 'CONFIRMED') {
        checkDocumentCurrency(order.currency);
        checkOrderAmounts({ ...order, ...data });
        reconcileManualOrder({ ...order, ...data });
      }
      if (data.customFields?.remainderCancellation !== undefined) throw new BusinessRuleError('Reserved order audit field.');
      if (data.customFields && ['legalEntityId', 'category', 'taxClassification'].some(key =>
        key in data.customFields! && data.customFields![key] !== customFieldsOf(order.customFields)[key])) {
        throw new BusinessRuleError('Order issuer and tax scope are fixed.');
      }
      const update: Prisma.SalesOrderUpdateInput = {};
      if (data.name !== undefined) update.name = data.name;
      if (data.expectedFulfillmentAt !== undefined) {
        update.expectedFulfillmentAt = data.expectedFulfillmentAt
          ? new Date(data.expectedFulfillmentAt)
          : null;
      }
      if (data.customFields !== undefined) {
        update.customFields = {
          ...customFieldsOf(order.customFields),
          ...data.customFields,
        } as Prisma.InputJsonValue;
      }
      if (wantsAmountEdit) {
        if (data.lineItems !== undefined) update.lineItems = orderLines(data.lineItems);
        if (data.subtotal !== undefined) update.subtotal = new Prisma.Decimal(data.subtotal);
        if (data.taxAmount !== undefined) update.taxAmount = new Prisma.Decimal(data.taxAmount);
        if (data.discountAmount !== undefined) update.discountAmount = new Prisma.Decimal(data.discountAmount);
        if (data.total !== undefined) update.total = new Prisma.Decimal(data.total);
      }
      if (data.status !== undefined && data.status !== current) {
        if (data.status === 'CANCELLED') {
          throw new BusinessRuleError('Use the cancel action to cancel an order');
        }
        if (!ORDER_FORWARD_TRANSITIONS[current].includes(data.status)) {
          throw new BusinessRuleError(`Order cannot transition from ${current} to ${data.status}`);
        }
        update.status = data.status;
        if (data.status === 'FULFILLED') update.fulfilledAt = ctx.now;
      }

      const trigger = update.status === 'CONFIRMED' ? 'ON_ACCEPTANCE'
        : update.status === 'FULFILLED' ? 'ON_DELIVERY' : null;
      const where = { id: order.id, tenantId, status: current, updatedAt: order.updatedAt };
      const updated = trigger || wantsAmountEdit
        ? await withCreditGate(prisma, {
          tenantId, accountId: order.accountId, actorId: actor(ctx).userId, entityType: 'ORDER',
          currency: order.currency, entityId: order.id,
          amount: trigger === 'ON_DELIVERY' ? '0' : String(data.total ?? order.total),
          retainOrder: trigger === 'ON_DELIVERY',
        }, async tx => {
          const row = await tx.salesOrder.update({ where, data: update });
          if (trigger) await processOrderMilestones(tx, tenantId, row.id, actor(ctx).userId, trigger, ctx.now);
          return row;
        }, async tx => {
          if (!wantsAmountEdit && trigger !== 'ON_ACCEPTANCE') return null;
          // Schedule creation takes this same lock. Check terms after waiting for a
          // concurrent creator, before the credit gate can persist an unrelated hold.
          await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${order.id} FOR UPDATE`;
          const plans = await tx.paymentSchedule.findMany({
            where: { tenantId, OR: [{ orderId: order.id }, ...(order.quoteId ? [{ quoteId: order.quoteId }] : [])] },
            select: { currency: true, total: true, orderId: true },
          });
          const plan = plans[0];
          if (plans.length > 1 || (plan && (
            (plan.orderId !== null && plan.orderId !== order.id) ||
            plan.currency !== order.currency || !plan.total.eq(data.total ?? order.total)
          ))) {
            throw new BusinessRuleError(
              'The order must match its payment schedule. Keep the scheduled currency and total or create a new draft with revised payment terms.'
            );
          }
          return null;
        })
        : await prisma.salesOrder.update({ where, data: update });
      await emitCommercialEvent(ctx, {
        type: 'order.updated',
        aggregateType: 'order',
        aggregateId: updated.id,
        payload: {
          orderId: updated.id,
          orderNumber: updated.orderNumber,
          accountId: updated.accountId,
          dealId: updated.dealId, quoteId: updated.quoteId,
          previousStatus: current,
          status: updated.status,
          draftInvoice: current !== 'CONFIRMED' && updated.status === 'CONFIRMED' &&
            (await policyFor(prisma, tenantId)).draftInvoice,
          total: Number(updated.total.toFixed(precision(updated.currency))),
          currency: updated.currency,
        },
      });
      return updated;
    },

    /**
     * RR-H15 — cancel/void an order. Permitted while the order is not yet
     * fulfilled/closed; a fulfilled order is a posted commercial record and can
     * no longer be cancelled. Captures the reason and stamps `cancelledAt`.
     */
    async cancelOrder(ctx: EngineContext, id: string, reason: string, remainderOnly = false) {
      const tenantId = actor(ctx).tenantId;
      const order = await prisma.salesOrder.findFirst({ where: { id, tenantId } });
      if (!order) throw new NotFoundError('SalesOrder', id);
      const current = order.status as SalesOrderStatus;
      if (remainderOnly) {
        if (!hasText(reason)) throw new BusinessRuleError('A reason is required to cancel the remainder.');
        if ((await resolveRecurringLines(prisma, tenantId, order.lineItems)).length) {
          throw new BusinessRuleError('Amend the recurring contract before cancelling deliveries.');
        }
        return prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
          const locked = await tx.salesOrder.findFirstOrThrow({ where: { tenantId, id } });
          const prior = customFieldsOf(locked.customFields);
          if (locked.status === 'FULFILLED' && prior.remainderCancellation) return locked;
          const { lines, totals, changes, fulfillmentIds } = await deliveredOrder(tx, locked);
          await requireCoveredAdvances(tx, tenantId, id, locked.currency, totals.total);
          const audit = { reason, actorId: actor(ctx).userId, at: ctx.now.toISOString(), changes, fulfillmentIds,
            originalLines: locked.lineItems, originalSubtotal: locked.subtotal.toString(), originalTotal: locked.total.toString(),
            originalDiscount: locked.discountAmount.toString(), originalTax: locked.taxAmount.toString() };
          const posted = await tx.salesOrder.update({
            where: { id, tenantId, status: 'FULFILLING', updatedAt: locked.updatedAt },
            data: { ...totals, status: 'FULFILLED', fulfilledAt: ctx.now, lineItems: lines,
              customFields: { ...prior, remainderCancellation: audit } as Prisma.InputJsonValue },
          });
          await emitCommercialEvent(ctx, {
            type: 'order.updated', aggregateType: 'order', aggregateId: id,
            payload: { orderId: id, orderNumber: locked.orderNumber, accountId: locked.accountId, quoteId: locked.quoteId,
              dealId: posted.dealId, previousStatus: locked.status, status: posted.status, reason, changes, fulfillmentIds,
              action: 'CANCEL_REMAINDER', total: Number(posted.total), currency: posted.currency },
          }, tx);
          return posted;
        });
      }
      if (current === 'CANCELLED') return order;
      if (current === 'FULFILLED' || current === 'CLOSED') {
        throw new BusinessRuleError(`A ${current} order cannot be cancelled`);
      }
      if (!hasText(reason)) {
        throw new BusinessRuleError('Order cancellation requires a reason');
      }
      const updated = await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${order.id} FOR UPDATE`;
        const cancelled = await tx.salesOrder.findFirst({ where: { tenantId, id, status: 'CANCELLED' } });
        if (cancelled) return cancelled;
        if (await tx.invoice.findFirst({ where: { tenantId, orderId: order.id, status: { not: 'VOID' } } }) ||
            await tx.orderFulfillment.findFirst({ where: { tenantId, orderId: order.id, status: { not: 'CANCELLED' } } })) {
          throw new BusinessRuleError('Reconcile active invoices and deliveries before cancelling this order.');
        }
        await requireSettledAdvances(tx, tenantId, id);
        if (await tx.subscription.findFirst({ where: {
          tenantId, accountId: order.accountId, customFields: { path: ['sourceOrderId'], equals: order.id },
          status: { notIn: ['CANCELLED','EXPIRED'] },
        } })) throw new BusinessRuleError('Cancel the linked subscription before cancelling this order.');
        const updated = await tx.salesOrder.update({
          where: { id: order.id, tenantId, status: current, updatedAt: order.updatedAt },
          data: {
            status: 'CANCELLED',
            cancelledAt: ctx.now,
            customFields: {
              ...customFieldsOf(order.customFields),
              cancelReason: reason,
              cancelledById: actor(ctx).userId,
            } as Prisma.InputJsonValue,
          },
        });
        await emitCommercialEvent(ctx, {
          type: 'order.cancelled',
          aggregateType: 'order',
          aggregateId: updated.id,
          payload: {
            orderId: updated.id,
            orderNumber: updated.orderNumber,
            accountId: updated.accountId,
            dealId: updated.dealId, quoteId: updated.quoteId,
            currency: updated.currency, total: updated.total.toString(),
            previousStatus: current,
            status: 'CANCELLED',
            reason,
          },
        }, tx);
        return updated;
      });
      return updated;
    },

    async convertQuoteToOrder(ctx: EngineContext, quoteId: string, meta: CpqTransitionMeta = {}) {
      const tenantId = actor(ctx).tenantId;
      const key = {
        tenantId, entity: 'quote', entityId: quoteId, action: 'CONVERT_TO_ORDER',
        idempotencyKey: meta.idempotencyKey?.trim() || 'convert-order',
      };
      // Fast path for lost HTTP responses. The same check runs under the
      // account lock in case another request committed while we waited.
      const replay = async (client: Pick<FinancePrisma, 'cpqTransitionLedger'>) => {
        const prior = await client.cpqTransitionLedger.findFirst({ where: key });
        if (prior?.status === 'SUCCEEDED') return { value: prior.result as unknown as SalesOrder };
        if (prior?.status === 'FAILED') {
          throw new BusinessRuleError('CPQ transition previously failed', { ledgerId: prior.id, error: prior.error });
        }
        return null;
      };
      const prior = await replay(prisma);
      if (prior) return prior.value;
      const audit = {
        ...key, actorId: actor(ctx).userId,
        correlationId: meta.correlationId ?? ctx.audit.correlationId ?? ctx.audit.requestId,
        source: meta.source ?? ctx.audit.source, sourceEventId: meta.sourceEventId,
        approvalRequestId: meta.approvalRequestId,
      };
      let subscriptionFailure = false;
      try {
        const quote = await transitionCpqEntity({
          tenantId,
          actorId: actor(ctx).userId,
          entity: 'quote',
          entityId: quoteId,
          action: 'CONVERT_TO_ORDER',
          idempotencyKey: key.idempotencyKey,
          payload: { now: ctx.now },
        }) as Awaited<ReturnType<typeof prisma.quote.findFirst>>;
        if (!quote) throw new NotFoundError('Quote', quoteId);
        if (meta.expectedQuoteVersion != null && quote.version !== meta.expectedQuoteVersion) {
          throw new BusinessRuleError('Quote revision changed before conversion');
        }
        checkDocumentCurrency(quote.currency);
        if (precision(quote.currency) !== 2) {
          checkOrderAmounts(quote);
          if ((await resolveRecurringLines(prisma, tenantId, quote.lineItems)).length) {
            throw new BusinessRuleError('Recurring billing is unavailable in this currency.');
          }
        }
        const pendingSignature = await prisma.quoteESignEnvelope.findFirst({
          where: { tenantId, quoteId: quote.id, status: { in: ['SENT', 'VIEWED'] } },
        });
        if (pendingSignature) {
          throw new BusinessRuleError('Quote has an open signature envelope; complete or void it before order conversion');
        }

        const order = await withCreditGate<SalesOrder>(prisma, {
          tenantId, accountId: quote.accountId, actorId: actor(ctx).userId,
          entityType: 'QUOTE', entityId: quote.id, currency: quote.currency, amount: quote.total.toString(),
        }, async tx => {
          // Serialize sibling quotes as well as retries of the same quote.
          if (quote.dealId && tx.$queryRaw) {
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${tenantId + ':deal-order:' + quote.dealId},0))`;
            const sibling = await tx.salesOrder.findFirst({ where: {
              tenantId, dealId: quote.dealId, quoteId: { not: quote.id }, status: { not: 'CANCELLED' },
            }, select: { id: true } });
            if (sibling) throw new BusinessRuleError('This deal already has an order. Cancel that order or use a separate deal.');
          }
          // STARTED may survive an interrupted pre-migration request. Only
          // resume after all current approval, revision and exposure checks.
          const existing = await tx.cpqTransitionLedger.findFirst({ where: key });
          const transition = existing ?? await tx.cpqTransitionLedger.create({ data: {
            ...audit, previousStatus: quote.status, status: 'STARTED',
          } });
          // BL-04: allocate inside the conversion transaction so a rolled-back
          // conversion never burns an order number.
          const orderNumber = await generateOrderNumber(tx, tenantId);
          const created = await tx.salesOrder.create({
            data: {
              tenantId,
              accountId: quote.accountId,
              contactId: quote.contactId,
              dealId: quote.dealId,
              quoteId: quote.id,
              ownerId: quote.ownerId,
              orderNumber,
              name: `Order from ${quote.quoteNumber}`,
              status: 'CONFIRMED',
              currency: quote.currency,
              subtotal: quote.subtotal,
              taxAmount: quote.taxAmount,
              discountAmount: quote.discountAmount,
              total: quote.total,
              orderedAt: ctx.now,
              lineItems: orderLines(quote.lineItems),
              customFields: {
                sourceQuoteId: quote.id,
                sourceQuoteNumber: quote.quoteNumber,
                sourceQuoteVersion: quote.version,
                ...Object.fromEntries(['legalEntityId', 'taxClassification', 'category']
                  .filter(key => hasText(customFieldsOf(quote.customFields)[key]))
                  .map(key => [key, String(customFieldsOf(quote.customFields)[key])])),
              },
            },
          });
          const converted = await tx.quote.update({
            where: {
              id: quote.id, tenantId, status: quote.status, version: quote.version,
              approvalRequired: quote.approvalRequired, approvalStatus: quote.approvalStatus,
            },
            data: { status: 'CONVERTED', version: { increment: 1 } },
          });
          await tx.quoteRevision.create({ data: {
            tenantId, quoteId: quote.id, version:converted.version, status:converted.status,
            reason:'quote.converted_to_order', createdById:actor(ctx).userId,
            snapshot:jsonSafe({...converted, orderNumber:created.orderNumber}),
          }});
          // RR-H9: consume promo redemptions atomically as part of the commit. A
          // capped promo throws here and rolls the whole conversion back.
          await commitPromoRedemptions(tx as unknown as SqlRunner, tenantId, quote.appliedPromos);
          await processOrderMilestones(tx, tenantId, created.id, actor(ctx).userId, 'ON_ACCEPTANCE', ctx.now);
          try {
            await createSubscriptionsForOrder(tx, ctx, quote, created);
          } catch (error) {
            subscriptionFailure = true;
            throw error;
          }
          await emitCommercialEvent(ctx, {
            type: 'quote.converted_to_order',
            aggregateType: 'quote',
            aggregateId: quote.id,
            payload: {
              draftInvoice: (await policyFor(tx as FinancePrisma, tenantId)).draftInvoice,
              quoteId: quote.id,
              quoteNumber: quote.quoteNumber,
              orderId: created.id,
              orderNumber: created.orderNumber,
              status: created.status,
              accountId: created.accountId,
              contactId: created.contactId,
              dealId: created.dealId,
              netAmount: Number(new Prisma.Decimal(created.total).minus(created.taxAmount ?? 0).toFixed(precision(created.currency))),
              total: Number(created.total.toFixed(precision(created.currency))),
              currency: created.currency,
              metadata: transitionMetadata({ ...meta, idempotencyKey: key.idempotencyKey }, transition.id),
            },
          }, tx);
          const result = attachTransitionLedgerId(created, transition.id);
          await tx.cpqTransitionLedger.update({
            where: { id: transition.id, tenantId, status: 'STARTED' },
            data: { status: 'SUCCEEDED', nextStatus: 'CONVERTED', result: jsonSafe(result) },
          });
          return result;
        }, replay);

        return order;
      } catch (error) {
        // Record the failed attempt only after the conversion transaction rolls back.
        // No order exists to reference and the event must not leak provider errors.
        if (subscriptionFailure) {
          await emitCommercialEvent(ctx, {
            topic: TOPICS.CONTRACTS, type: 'subscription.creation_failed',
            aggregateType: 'quote', aggregateId: quoteId,
            payload: { quoteId, correlationId: audit.correlationId, conversionRolledBack: true,
              error: error instanceof BusinessRuleError ? 'Subscription validation failed' : 'Subscription creation unavailable' },
          });
        }
        // Only deterministic business denials survive a rolled-back conversion.
        // Transport failures and credit holds must leave the original key retryable.
        if (!(error instanceof BusinessRuleError)) throw error;
        const committed = await replay(prisma);
        if (committed) return committed.value;
        try {
          await prisma.cpqTransitionLedger.create({ data: {
            ...audit, status: 'FAILED', error: structuredError(error),
            // A caller without an explicit key must be able to retry after approval.
            idempotencyKey: meta.idempotencyKey?.trim() || randomUUID(),
          } });
        } catch (conflict) {
          if (!(conflict instanceof Prisma.PrismaClientKnownRequestError) || conflict.code !== 'P2002') throw conflict;
          // A concurrent request may have committed after our last read.
          const winner = await replay(prisma);
          if (winner) return winner.value;
        }
        throw error;
      }
    },

    async listQuoteRevisions(ctx: EngineContext, quoteId: string) {
      return prisma.quoteRevision.findMany({
        where: { tenantId: actor(ctx).tenantId, quoteId },
        orderBy: { version: 'desc' },
      });
    },

    async listQuoteDocuments(ctx: EngineContext, quoteId: string) {
      return prisma.quoteDocument.findMany({
        where: { tenantId: actor(ctx).tenantId, quoteId },
        orderBy: { createdAt: 'desc' },
      });
    },

    async renderQuoteDocument(ctx: EngineContext, quoteId: string, input: RenderQuoteDocumentInput) {
      const tenantId = actor(ctx).tenantId;
      const quote = await prisma.quote.findFirst({ where: { id: quoteId, tenantId } });
      if (!quote) throw new NotFoundError('Quote', quoteId);
      if (quote.expiresAt && quote.expiresAt.getTime() <= ctx.now.getTime()) {
        throw new BusinessRuleError('Expired quotes cannot be rendered into customer documents');
      }

      const templateId = input.templateId ?? quote.templateId;
      const template = await prisma.quoteTemplate.findFirst({
        where: {
          tenantId, isActive: true, status: 'ACTIVE', contentType: 'text/html',
          ...(templateId ? { id: templateId } : { isDefault: true }),
        },
        orderBy: { version: 'desc' },
      });
      if (templateId && !template?.body) {
        throw new BusinessRuleError('The selected template is unavailable. Choose another active template.');
      }
      const account = await callInternalService<{ data?: { id:string; name:string } }>({
        service:'crm-service', tenantId, baseUrl:process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
        path:'/api/v1/internal/accounts/'+encodeURIComponent(quote.accountId),timeoutMs:2500,
      }).catch(()=>null);
      const issuer = await resolveIssuer(prisma, tenantId, quote.customFields);
      const quotePayload: Record<string,unknown> = { ...quote,
        companyName: issuer.legalName, taxRegistrationNo: issuer.taxRegistrationNo,
        accountName:account?.data?.id === quote.accountId ? account.data.name : undefined };
      const renderedHtml = template?.body
        ? [
          issuer.legalName ? '<p><strong>' + escapeHtml(issuer.legalName) + '</strong></p>' : '',
          issuer.taxRegistrationNo ? '<p>Tax registration: ' + escapeHtml(issuer.taxRegistrationNo) + '</p>' : '',
          replaceTemplateVariables(template.body, quotePayload),
        ].join('')
        : renderDefaultQuoteHtml(quotePayload);
      checkDocumentCurrency(quote.currency);
      const content = await buildQuoteDocumentContent(input.format, renderedHtml, quotePayload, Boolean(template?.body));
      const contentChecksum = checksum(content);
      const document = await prisma.quoteDocument.create({
        data: {
          tenantId,
          quoteId: quote.id,
          templateId: template?.id ?? null,
          format: input.format,
          status: 'RENDERED',
          fileName: `${quote.quoteNumber}-v${quote.version}.${input.format.toLowerCase()}`,
          contentType: quoteDocumentContentType(input.format),
          renderedHtml,
          contentBase64: content.toString('base64'),
          contentSize: content.length,
          checksum: contentChecksum,
          renderData: {
            quoteNumber: quote.quoteNumber,
            quoteVersion: quote.version,
            amount: quote.total.toFixed(precision(quote.currency)), currency: quote.currency, contactId: quote.contactId,
            templateVersion: template?.version ?? null,
            renderedAs: input.format,
            checksum: contentChecksum,
            contentSize: content.length,
          } as Prisma.InputJsonValue,
          generatedById: actor(ctx).userId,
          generatedAt: ctx.now,
        },
      });

      await emitCommercialEvent(ctx, {
        type: 'quote.document.rendered',
        aggregateType: 'quote_document',
        aggregateId: document.id,
        payload: {
          documentId: document.id,
          quoteId: quote.id,
          quoteNumber: quote.quoteNumber,
          accountId: quote.accountId,
          contactId: quote.contactId,
          dealId: quote.dealId,
          format: document.format,
          fileName: document.fileName,
          contentType: document.contentType,
        },
      });

      return document;
    },

    async downloadQuoteDocument(ctx: EngineContext, documentId: string) {
      const document = await prisma.quoteDocument.findFirst({ where: { id: documentId, tenantId: actor(ctx).tenantId } });
      if (!document) throw new NotFoundError('QuoteDocument', documentId);
      if (document.contentBase64) {
        const content = Buffer.from(document.contentBase64, 'base64');
        return {
          kind: 'binary' as const,
          content,
          contentType: document.contentType,
          fileName: document.fileName,
        };
      }
      if (document.format !== 'HTML') {
        return {
          kind: 'tracked' as const,
          data: {
            documentId: document.id,
            status: document.status,
            format: document.format,
            storageKey: document.storageKey,
            downloadUrl: document.storageKey ? `/api/v1/storage/${document.storageKey}` : null,
            message: 'Binary export job is tracked; storage URL is populated by the document worker.',
          },
        };
      }
      return {
        kind: 'html' as const,
        html: document.renderedHtml ?? '',
        fileName: document.fileName,
      };
    },

    async listQuoteESignEnvelopes(ctx: EngineContext, quoteId: string) {
      return prisma.quoteESignEnvelope.findMany({
        where: { tenantId: actor(ctx).tenantId, quoteId },
        orderBy: { createdAt: 'desc' },
      });
    },

    async sendQuoteForSignature(ctx: EngineContext, quoteId: string, input: SendSignatureInput, meta: CpqTransitionMeta = {}) {
      const tenantId = actor(ctx).tenantId;
      return persistCpqTransition(ctx, {
        entity: 'quote',
        entityId: quoteId,
        action: 'REQUEST_SIGNATURE',
        nextStatus: 'SIGNATURE_REQUESTED',
        ...meta,
      }, async (transitionLedgerId) => {
      const quote = await transitionCpqEntity({
        tenantId,
        actorId: actor(ctx).userId,
        entity: 'quote',
        entityId: quoteId,
        action: 'REQUEST_SIGNATURE',
        idempotencyKey: meta.idempotencyKey,
        payload: { now: ctx.now, documentId: input.documentId },
      }) as Awaited<ReturnType<typeof prisma.quote.findFirst>>;
      if (!quote) throw new NotFoundError('Quote', quoteId);

      const evidence = await deliveredPackage(prisma, tenantId, quote);
      if (input.documentId && input.documentId !== evidence.documentId) {
        throw new BusinessRuleError('Only the delivered quote document can be signed.');
      }
      if (input.provider !== 'INTERNAL') throw new BusinessRuleError('External signature provider is not enabled.');
      const expiry = new Date(Math.min(quote.expiresAt?.getTime() ?? Infinity, quote.validUntil?.getTime() ?? Infinity,
        ctx.now.getTime() + 14 * 86400000, input.expiresAt ? Date.parse(input.expiresAt) : Infinity));
      if (!(expiry > ctx.now)) throw new BusinessRuleError('Signature expiry must be in the future.');
      await verifyRecipient(tenantId, quote, input.recipientEmail);
      const envelope = await prisma.quoteESignEnvelope.create({
        data: {
          tenantId,
          quoteId: quote.id,
          documentId: evidence.documentId,
          provider: input.provider,
          providerEnvelopeId: `env-${quote.quoteNumber}-${ctx.now.getTime()}`,
          status: 'SENT',
          recipientName: input.recipientName,
          recipientEmail: input.recipientEmail,
          sentById: actor(ctx).userId,
          sentAt: ctx.now,
          expiresAt: expiry,
          auditTrail: [
            { ...evidence, action: 'SENT', actor: actor(ctx).userId, at: ctx.now.toISOString(), recipientEmail: input.recipientEmail },
          ] as Prisma.InputJsonValue,
        },
      });
      await emitCommercialEvent(ctx, {
        type: 'quote.signature_requested',
        aggregateType: 'quote',
        aggregateId: quote.id,
        payload: {
          envelopeId: envelope.id,
          quoteId: quote.id,
          quoteNumber: quote.quoteNumber,
          accountId: quote.accountId,
          contactId: quote.contactId,
          dealId: quote.dealId,
          recipientEmail: envelope.recipientEmail,
          status: quote.status,
          metadata: transitionMetadata(meta, transitionLedgerId),
        },
      });
      return envelope;
      });
    },

    async updateQuoteSignature(ctx: EngineContext, envelopeId: string, input: UpdateSignatureInput, meta: CpqTransitionMeta = {},
      buyer?: { acceptedBy: string; email: string; accountId: string; contactId: string; version: number }) {
      const tenantId = actor(ctx).tenantId;
      const existing = await prisma.quoteESignEnvelope.findFirst({ where: { id: envelopeId, tenantId } });
      if (!existing) throw new NotFoundError('QuoteESignEnvelope', envelopeId);
      const auditTrail = Array.isArray(existing.auditTrail) ? existing.auditTrail : [];
      if (input.status === 'SIGNED') {
        // Only the authenticated account portal can supply this server-side
        // identity. A seller cannot complete their own envelope by PATCH.
        if (!buyer || ctx.audit.source !== 'system' || !buyer.acceptedBy.startsWith('portal-user:') ||
            buyer.email.toLowerCase() !== existing.recipientEmail.toLowerCase()) {
          throw new BusinessRuleError('Buyer portal approval is required to record a signature.');
        }
        return persistCpqTransition(ctx, {
          entity: 'quote',
          entityId: existing.quoteId,
          action: 'MARK_SIGNED',
          idempotencyKey: meta.idempotencyKey ?? `${envelopeId}.SIGNED`,
          correlationId: meta.correlationId,
          source: meta.source ?? ctx.audit.source,
          sourceEventId: meta.sourceEventId,
          nextStatus: 'ACCEPTED',
        }, async (transitionLedgerId) => {
          const quote = await transitionCpqEntity({
            tenantId,
            actorId: actor(ctx).userId,
            entity: 'quote',
            entityId: existing.quoteId,
            action: 'MARK_SIGNED',
            idempotencyKey: meta.idempotencyKey ?? `${envelopeId}.SIGNED`,
            payload: { now: ctx.now, envelopeId },
          }) as Awaited<ReturnType<typeof prisma.quote.findFirst>>;
          if (!quote) throw new NotFoundError('Quote', existing.quoteId);
          if (existing.provider !== 'INTERNAL' || buyer.accountId !== quote.accountId || buyer.contactId !== quote.contactId ||
              buyer.version !== quote.version || !['SENT', 'VIEWED'].includes(existing.status) ||
              !existing.expiresAt || existing.expiresAt <= ctx.now) {
            throw new BusinessRuleError('Signature envelope is closed or expired');
          }
          await verifyRecipient(tenantId, quote, buyer.email);
          const evidence = await deliveredPackage(prisma, tenantId, quote);
          const sent = customFieldsOf(auditTrail.find(row => customFieldsOf(row).action === 'SENT'));
          if (existing.documentId !== evidence.documentId || sent.recipientEmail !== existing.recipientEmail ||
              Object.entries(evidence).some(([key, value]) => sent[key] !== value)) {
            throw new BusinessRuleError('Signature evidence does not match this quote revision and buyer.');
          }
          // Only commit the signature if the same approved quote is still current.
          // The new revision is also the prerequisite for CONVERT_TO_ORDER.
          return prisma.$transaction(async tx => {
            await guardDealAcceptance(tx, quote);
            const accepted = await tx.quote.update({
              where: {
                id: quote.id, tenantId, status: quote.status, version: quote.version,
                approvalRequired: quote.approvalRequired, approvalStatus: quote.approvalStatus,
              },
              data: { status: 'ACCEPTED', acceptedAt: ctx.now, version: { increment: 1 } },
            });
            await tx.quoteRevision.create({ data: {
              tenantId, quoteId: quote.id, version: quote.version + 1,
              status: 'ACCEPTED', reason: 'quote.signed', createdById: buyer.acceptedBy,
              snapshot: quoteRevisionSnapshot(accepted as unknown as Record<string, unknown>, { envelopeId, signature: { ...evidence, recipientEmail: existing.recipientEmail } }),
            } });
            const updated = await tx.quoteESignEnvelope.update({
              where: { id: envelopeId, tenantId, quoteId: quote.id, status: existing.status },
              data: {
                status: input.status,
                signedAt: ctx.now,
                declinedReason: input.declinedReason ?? existing.declinedReason,
                auditTrail: [
                  { ...evidence, recipientEmail: existing.recipientEmail, action: input.status, actor: buyer.acceptedBy, at: ctx.now.toISOString(), reason: input.declinedReason ?? null },
                  ...auditTrail,
                ] as Prisma.InputJsonValue,
              },
            });
            const signedMeta = { ...meta, idempotencyKey: meta.idempotencyKey ?? `${envelopeId}.SIGNED` };
            await emitCommercialEvent(ctx, {
              type: 'quote.signed',
              aggregateType: 'quote',
              aggregateId: existing.quoteId,
              payload: {
                envelopeId: updated.id,
                quoteId: existing.quoteId,
                quoteNumber: quote.quoteNumber,
                accountId: quote.accountId,
                contactId: quote.contactId,
                dealId: quote.dealId,
                status: 'ACCEPTED',
                declinedReason: updated.declinedReason,
                metadata: transitionMetadata(signedMeta, transitionLedgerId),
              },
            }, tx);
            await emitAcceptedQuote(tx, ctx, accepted, signedMeta, transitionLedgerId);
            return updated;
          });
        });
      }
      if (!['SENT', 'VIEWED'].includes(existing.status)) throw new BusinessRuleError('Signature envelope is closed');
      const updated = await prisma.quoteESignEnvelope.update({
        where: { id: envelopeId, tenantId, status: existing.status },
        data: {
          status: input.status,
          viewedAt: input.status === 'VIEWED' ? ctx.now : existing.viewedAt,
          signedAt: existing.signedAt,
          declinedAt: input.status === 'DECLINED' ? ctx.now : existing.declinedAt,
          declinedReason: input.declinedReason ?? existing.declinedReason,
          auditTrail: [
            { action: input.status, actor: actor(ctx).userId, at: ctx.now.toISOString(), reason: input.declinedReason ?? null },
            ...auditTrail,
          ] as Prisma.InputJsonValue,
        },
      });
      await emitCommercialEvent(ctx, {
        type: `quote.esign.${input.status.toLowerCase()}`,
        aggregateType: 'quote_esign',
        aggregateId: updated.id,
        payload: {
          envelopeId: updated.id,
          quoteId: existing.quoteId,
          status: updated.status,
          declinedReason: updated.declinedReason,
        },
      });
      return updated;
    },

    async listQuoteTemplates(ctx: EngineContext) {
      return prisma.quoteTemplate.findMany({
        where: { tenantId: actor(ctx).tenantId },
        orderBy: [{ isDefault: 'desc' }, { name: 'asc' }, { version: 'desc' }],
      });
    },

    async createQuoteTemplate(ctx: EngineContext, data: QuoteTemplateInput): Promise<QuoteTemplate> {
      const tenantId = actor(ctx).tenantId;
      assertTemplateContent(data);
      return prisma.$transaction(async tx => {
        if (data.isDefault) {
          await tx.quoteTemplate.updateMany({
            where: { tenantId, isDefault: true },
            data: { isDefault: false },
          });
        }
        return tx.quoteTemplate.create({
          data: {
            tenantId,
            name: data.name,
            description: data.description,
            storageKey: data.storageKey ?? templateStorageKey(tenantId, data.name),
            version: data.version ?? 1,
            status: data.status ?? (data.isActive === false ? 'ARCHIVED' : 'ACTIVE'),
            contentType: data.contentType ?? 'text/html',
            body: data.body ?? null,
            variables: jsonSafe(data.variables ?? []),
            isDefault: data.isDefault ?? false,
            isActive: data.isActive ?? true,
            language: data.language ?? 'en',
          },
        });
      });
    },

    async updateQuoteTemplate(ctx: EngineContext, id: string, data: Partial<QuoteTemplateInput>): Promise<QuoteTemplate> {
      const tenantId = actor(ctx).tenantId;
      const existing = await prisma.quoteTemplate.findFirst({ where: { id, tenantId } });
      if (!existing) throw new NotFoundError('QuoteTemplate', id);
      if (data.contentType !== undefined || data.body !== undefined || data.contentBase64 !== undefined) {
        assertTemplateContent({
          name: data.name ?? existing.name,
          contentType: data.contentType ?? (existing.contentType as QuoteTemplateInput['contentType']),
          body: data.body ?? existing.body ?? undefined,
          contentBase64: data.contentBase64,
        });
      }
      if (data.isDefault) {
        await prisma.quoteTemplate.updateMany({
          where: { tenantId, isDefault: true, id: { not: id } },
          data: { isDefault: false },
        });
      }

      return prisma.quoteTemplate.update({
        where: { id, tenantId },
        data: {
          description: data.description,
          storageKey: data.storageKey,
          status: data.status,
          contentType: data.contentType,
          body: data.body,
          variables: data.variables === undefined ? undefined : jsonSafe(data.variables),
          isDefault: data.isDefault,
          isActive: data.isActive,
        },
      });
    },
  };
}

export type CommercialRecordsUseCase = ReturnType<typeof createCommercialRecordsUseCase>;
