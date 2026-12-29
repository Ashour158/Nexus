import { createHash } from 'node:crypto';
import { deliveredPackage } from './quote-package.js';
import { verifyQuoteRelease } from './quote-release.js';
import { checkDocumentCurrency, check, precision } from '../lib/settlement-engine.js';
import type { CpqPricingResult, PaginatedResult } from '@nexus/shared-types';
import { snapshotServiceCosts } from './service-margin.js';
import type { CpqPricingResultEx } from '../cpq/pricing-engine.js';
import {
  BusinessRuleError,
  callInternalService,
  ConflictError,
  NexusError,
  NotFoundError,
} from '@nexus/service-utils';
import type {
  CreateQuoteInput,
  QuoteListQuery,
  UpdateQuoteInput,
} from '@nexus/validation';
import type { NexusProducer } from '@nexus/kafka';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type {
  Quote,
  QuoteStatus,
} from '../../../../node_modules/.prisma/finance-client/index.js';
import { approvalPolicy, fields, repriceDiscount, requestQuoteDecision } from './quote-pricing.js';
import type { FinancePrisma } from '../prisma.js';
import { toPaginatedResult } from '@nexus/shared-types';

// ─── Types ──────────────────────────────────────────────────────────────────

type QuoteListFilters = Omit<
  QuoteListQuery,
  'page' | 'limit' | 'sortBy' | 'sortDir' | 'cursor'
> & { contactId?: string; owners?: string[] };

type ContactLinkedCreateQuoteInput = Omit<CreateQuoteInput, 'priceBookId'> & {
  contactId?: string;
  /** Price Books (feature 1) — optional; threaded onto Quote.priceBookId. */
  priceBookId?: string | null;
  requestedById?: string;
  serviceTicketId?: string;
  /** Loaded by the commercial use case, never from a client request. */
  sourceRfqUpdatedAt?: Date;
  coverageRevision?: string;
  deskSource?: import('./service-estimates.js').DeskSource;
};

interface ListPagination {
  page: number;
  limit: number;
  sortDir: 'asc' | 'desc';
}

/**
 * Quote with its denormalized line-items payload. The line items are
 * persisted as JSON (`Quote.lineItems`) — the structure mirrors the
 * `CpqPricingResult.items` shape.
 */
export type QuoteWithLineItems = Quote;

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Generates the next tenant quote number from the admin-controlled
 * `QuoteNumberConfig` (prefix / separator / year / padding / yearly reset). The
 * sequence is incremented inside a transaction so concurrent quote creation can
 * never mint the same number (the old count()-based scheme was race-prone).
 */
export async function generateQuoteNumber(
  prisma: FinancePrisma,
  tenantId: string
): Promise<string> {
  const year = new Date().getUTCFullYear();
  return prisma.$transaction(async (tx) => {
    // A non-empty upsert serializes first use and concurrent allocations
    // on this tenant's row before reading the counter.
    const cfg = await tx.quoteNumberConfig.upsert({
      where: { tenantId }, create: { tenantId }, update: { nextSequence: { increment: 0 } },
    });

    let seq = cfg.nextSequence;
    let lastYear = cfg.lastYear;
    if (cfg.resetYearly && cfg.includeYear && cfg.lastYear !== year) {
      if (cfg.lastYear != null) seq = 1;
      lastYear = year;
    }
    await tx.quoteNumberConfig.update({
      where: { tenantId },
      data: { nextSequence: seq + 1, lastYear },
    });

    const parts = [cfg.prefix];
    if (cfg.includeYear) parts.push(String(year));
    parts.push(String(seq).padStart(Math.max(1, cfg.padding), '0'));
    return parts.join(cfg.separator);
  });
}

/**
 * QuoteTemplate.variables is stored as a JSON ARRAY (schema default `[]`), where
 * each entry is a `{ key, value }` or `{ name, default }` descriptor — NOT a plain
 * object keyed by variable name. This normalizes either shape (array of entries or
 * a legacy keyed object) into a flat `{ key: stringValue }` lookup so structured
 * defaults (terms / paymentTerms / notes) actually resolve.
 */
function normalizeTemplateVariables(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (key: unknown, value: unknown) => {
    if (typeof key !== 'string' || key.trim().length === 0) return;
    if (value === null || value === undefined) return;
    out[key] = typeof value === 'string' ? value : String(value);
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const key = typeof e.key === 'string' ? e.key : typeof e.name === 'string' ? e.name : undefined;
      const value = e.value ?? e.default ?? e.defaultValue;
      put(key, value);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) put(k, v);
  }
  return out;
}

/**
 * Pulls default terms / payment terms / notes / validity from an active
 * QuoteTemplate so a quote created against a template inherits its boilerplate
 * (only where the request didn't already supply the field).
 */
async function applyTemplateDefaults(
  prisma: FinancePrisma,
  tenantId: string,
  templateId: string | null | undefined,
  data: { terms?: string | null; paymentTerms?: string | null; notes?: string | null }
): Promise<{ terms?: string | null; paymentTerms?: string | null; notes?: string | null }> {
  if (!templateId) return data;
  const tpl = await prisma.quoteTemplate.findFirst({
    where: { id: templateId, tenantId, status: 'ACTIVE', isActive: true, contentType: 'text/html' },
  });
  if (!tpl) throw new BusinessRuleError('Choose an active quote template in this workspace.');
  const vars = normalizeTemplateVariables(tpl.variables);
  return {
    terms: data.terms ?? (vars.terms ?? null),
    paymentTerms: data.paymentTerms ?? (vars.paymentTerms ?? null),
    notes: data.notes ?? (vars.notes ?? null),
  };
}

function buildWhere(
  tenantId: string,
  f: QuoteListFilters
): Prisma.QuoteWhereInput {
  // Default quote lists exclude archived rows so the hot list stays clean.
  // Archived quotes are read exclusively via `listArchivedQuotes` below.
  const where: Prisma.QuoteWhereInput = { tenantId, archivedAt: null };
  if (f.dealId) where.dealId = f.dealId;
  if (f.accountId) where.accountId = f.accountId;
  if (f.contactId) where.contactId = f.contactId;
  if (f.ownerId) where.ownerId = f.ownerId;
  if (f.owners) where.AND = { ownerId: { in: f.owners } };
  if (f.status) where.status = f.status;
  return where;
}

function toPrismaDecimal(value: number): Prisma.Decimal {
  return new Prisma.Decimal(value);
}

function toDecimal(value: unknown): Prisma.Decimal {
  if (value === null || value === undefined) return new Prisma.Decimal(0);
  if (value instanceof Prisma.Decimal) return value;
  const n = typeof value === 'number' || typeof value === 'string' ? value : String(value);
  try {
    return new Prisma.Decimal(n);
  } catch {
    return new Prisma.Decimal(0);
  }
}

/**
 * RR-H7 — single source of truth for quote money. Derives all four monetary
 * fields from the (denormalized) line items using decimal.js so the invariant
 *
 *     total = grossSubtotal − discount + tax
 *
 * holds exactly once. `subtotal` is the GROSS sum of `listPrice × qty` BEFORE
 * discount (matching the invoice service's `computeTotals` convention); the
 * discount is then subtracted a single time. Discount edits allocate the new
 * price and tax to every line through repriceDiscount before persistence.
 */
export function computeQuoteTotals(
  rawItems: unknown, currency = 'USD'
): { subtotal: number; discountAmount: number; taxAmount: number; total: number } {
  const items = Array.isArray(rawItems)
    ? (rawItems as Array<Record<string, unknown>>)
    : [];
  let gross = new Prisma.Decimal(0);
  let lineDiscount = new Prisma.Decimal(0);
  let tax = new Prisma.Decimal(0);
  for (const item of items) {
    const qty = toDecimal(item.quantity);
    const listPrice = toDecimal(item.listPrice);
    const unitPrice = toDecimal(item.unitPrice);
    if (precision(currency) !== 2) {
      check([listPrice, unitPrice, toDecimal(item.taxAmount)].every(n => n.isFinite() && n.gte(0) && n.dp() <= precision(currency)),
        'Quote prices exceed the allowed currency precision.');
    }
    gross = gross.plus(listPrice.times(qty));
    lineDiscount = lineDiscount.plus(listPrice.minus(unitPrice).times(qty));
    tax = tax.plus(toDecimal(item.taxAmount));
  }
  const discount = lineDiscount;
  const total = gross.minus(discount).plus(tax);
  if (precision(currency) !== 2) check(total.gte(0) && gross.lt('1000000000000') && total.lt('1000000000000'),
    'Quote exceeds the safe range for exact minor units.');
  return {
    subtotal: Number(gross.toFixed(precision(currency))),
    discountAmount: Number(discount.toFixed(precision(currency))),
    taxAmount: Number(tax.toFixed(precision(currency))),
    total: Number(total.toFixed(precision(currency))),
  };
}

export async function evaluateQuotePricing(db: FinancePrisma, tenantId: string, currency: string,
  pricing: CpqPricingResultEx, items: Array<{ productId: string; quantity: number; manualOverridePrice?: number | string }>) {
  checkDocumentCurrency(currency);
  const totals = computeQuoteTotals(pricing.items, currency);
  const policy = await approvalPolicy(db, tenantId, {
    ...totals, currency, marginTotal: pricing.marginTotal,
  }, pricing.marginApproverRole);
  const approvalRequired = pricing.approvalRequired || policy.level > 0;
  const approvalReasons = [...new Set([...pricing.approvalReasons, ...policy.reasons])];
  const discrepancies = (items ?? []).flatMap((item, index) => {
    const priced = pricing.items[index];
    if (item.manualOverridePrice == null || !priced || Number(item.manualOverridePrice) === priced.unitPrice) return [];
    return [{ index, productId: item.productId, quantity: item.quantity, requested: Number(item.manualOverridePrice),
      calculated: priced.unitPrice, reason: priced.unitPrice < Number(item.manualOverridePrice) ?
        'A lower calculated price applies after pricing rules and payment terms.' :
        'The requested price is below the calculated selling price.' }];
  });
  const priceReview = discrepancies.length ? createHash('sha256').update(JSON.stringify([
    tenantId, currency, items.map(i => [i.productId, i.quantity, i.manualOverridePrice]), totals, discrepancies, policy.policyVersion,
  ])).digest('hex') : null;
  return { totals, policy, approvalRequired, approvalReasons, discrepancies, priceReview,
    requiredApprovalLevel: Math.max(policy.level, approvalRequired ? 1 : 0) };
}

function assertFutureDate(date: Date | null | undefined, label: string) {
  if (!date) {
    throw new BusinessRuleError(`${label} is required`);
  }
  if (date.getTime() <= Date.now()) {
    throw new BusinessRuleError(`${label} must be in the future`);
  }
}

function assertInStatus(quote: Quote, allowed: QuoteStatus[], action: string) {
  if (!allowed.includes(quote.status)) {
    throw new BusinessRuleError(
      `Cannot ${action} a quote in status ${quote.status}`
    );
  }
}

async function requireOpenDeal(tx: Pick<Prisma.TransactionClient, '$queryRaw' | 'quote'>, quote: Quote) {
  if (!quote.dealId) return;
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${quote.tenantId + ':deal-order:' + quote.dealId},0))`;
  const sibling = await tx.quote.findFirst({
    where: { tenantId: quote.tenantId, dealId: quote.dealId, id: { not: quote.id },
      status: { in: ['ACCEPTED', 'SIGNED', 'CONVERTED'] } },
    select: { id: true },
  });
  if (sibling) throw new NexusError('DEAL_QUOTE_ACCEPTED', 'Another quote has already been accepted for this deal.', 409);
}

export async function guardDealAcceptance(tx: Pick<Prisma.TransactionClient, '$queryRaw' | 'quote'>, quote: Quote) {
  if (!quote.dealId) return;
  await requireOpenDeal(tx, quote);
  // The caller holds the deal lock until both acceptance and retirement commit.
  await tx.quote.updateMany({
    where: { tenantId: quote.tenantId, dealId: quote.dealId, id: { not: quote.id },
      status: { in: ['SENT', 'VIEWED'] }, archivedAt: null },
    data: { status: 'SUPERSEDED', version: { increment: 1 } },
  });
}

export function quoteSnapshot(quote: Quote): Prisma.InputJsonValue {
  return {
    id: quote.id,
    quoteNumber: quote.quoteNumber,
    version: quote.version,
    status: quote.status,
    dealId: quote.dealId,
    accountId: quote.accountId,
    contactId: quote.contactId,
    ownerId: quote.ownerId,
    currency: quote.currency,
    subtotal: quote.subtotal.toString(),
    discountAmount: quote.discountAmount.toString(),
    taxAmount: quote.taxAmount.toString(),
    total: quote.total.toString(),
    marginTotal: quote.marginTotal?.toString() ?? null,
    validUntil: quote.validUntil?.toISOString() ?? null,
    expiresAt: quote.expiresAt?.toISOString() ?? null,
    approvalRequired: quote.approvalRequired,
    approvalStatus: quote.approvalStatus,
    lineItems: quote.lineItems,
    pricingBreakdown: quote.pricingBreakdown,
    customFields: quote.customFields,
  } as Prisma.InputJsonValue;
}

export function normalizeQuoteLines(
  tenantId: string,
  quoteId: string,
  pricingResult: Pick<CpqPricingResult, 'items'>
) {
  return pricingResult.items.map((item, index) => ({
    tenantId,
    quoteId,
    productId: item.productId,
    productName: item.productName,
    // Governance: every line carries a non-empty name AND description. Prefer an
    // explicit note/description, else fall back to the product name so a line is
    // never persisted blank.
    description: item.notes?.trim() || item.productName || 'Line item',
    quantity: toPrismaDecimal(item.quantity),
    listPrice: toPrismaDecimal(item.listPrice),
    unitPrice: toPrismaDecimal(item.unitPrice),
    discountPercent: toPrismaDecimal(item.discountPercent),
    discountAmount: toPrismaDecimal(item.discountAmount * item.quantity),
    taxPercent: toPrismaDecimal(item.taxPercent),
    taxAmount: toPrismaDecimal(item.taxAmount),
    lineTotal: toPrismaDecimal(item.total),
    sortOrder: index,
    source: 'CPQ',
    customFields: {} as Prisma.InputJsonValue,
  }));
}

export async function replaceQuoteLines(tx: Prisma.TransactionClient, quote: Quote) {
  const { tenantId, id: quoteId } = quote;
  await tx.quoteLine.deleteMany({ where: { tenantId, quoteId } });
  await tx.quoteLine.createMany({ data: normalizeQuoteLines(tenantId, quoteId, {
    items: quote.lineItems as unknown as CpqPricingResult['items'],
  }) });
}

async function dispatchPendingQuote(prisma: FinancePrisma, tenantId: string, quote: Quote, requestedBy: string) {
  const where = { id: quote.id, tenantId, status: 'PENDING_APPROVAL' as const, version: quote.version };
  let approvalRequestId: string;
  try {
    approvalRequestId = await requestQuoteDecision(tenantId, quote, requestedBy, quote.version);
  } catch {
    await prisma.quote.update({ where, data: { approvalStatus: 'REQUEST_FAILED' } });
    return { ...quote, approvalStatus: 'REQUEST_FAILED' };
  }
  return prisma.quote.update({ where, data: {
    pricingBreakdown: { ...fields(quote.pricingBreakdown), approvalRequestId,
      approvalVersion: quote.version } as Prisma.InputJsonObject,
  } });
}

async function persistQuoteArtifacts(
  prisma: FinancePrisma,
  tenantId: string,
  quote: Quote,
  reason: string,
  createdById?: string,
  pricingResult?: CpqPricingResult,
  transaction?: Prisma.TransactionClient,
) {
  // DI-01: the quote line-items and the initial revision must be persisted
  // atomically. Previously these ran as separate awaits — a failed revision
  // write left a quote with no revision, which makes CONVERT_TO_ORDER / EXPIRE
  // throw "revision stale/missing" forever. Wrap all writes in one transaction.
  const persist = async (tx: Prisma.TransactionClient) => {
    const db = tx as unknown as {
      quoteLine?: { deleteMany: Function; createMany: Function };
      quoteRevision?: { createMany: Function };
    };

    if (pricingResult && db.quoteLine) {
      await db.quoteLine.deleteMany({ where: { tenantId, quoteId: quote.id } });
      await db.quoteLine.createMany({
        data: normalizeQuoteLines(tenantId, quote.id, pricingResult),
      });
    }

    if (db.quoteRevision) {
      // createMany + skipDuplicates preserves the previous P2002 tolerance
      // (duplicate (tenant, quote, version) revision) without a failed INSERT
      // poisoning the surrounding interactive transaction.
      await db.quoteRevision.createMany({
        data: [
          {
            tenantId,
            quoteId: quote.id,
            version: quote.version,
            reason,
            status: quote.status,
            snapshot: quoteSnapshot(quote),
            createdById: createdById ?? null,
          },
        ],
        skipDuplicates: true,
      });
    }
  };
  if (transaction) await persist(transaction);
  else await prisma.$transaction(persist);
}

// ─── Service Factory ────────────────────────────────────────────────────────

/**
 * Quotes service (Section 40, quotes persistence). The CPQ pricing engine is
 * stateless and calculates the waterfall — this service persists the result
 * as a versioned `Quote` with denormalized line items, enforces the DRAFT →
 * SENT → ACCEPTED/REJECTED lifecycle, and publishes `quote.*` events so the
 * notification and commission pipelines can react.
 */
export function createQuotesService(
  prisma: FinancePrisma,
  _producer: NexusProducer
) {
  // Historical sales may predate atomic sibling retirement. Display a closed
  // offer without giving its owner the winning quote's identity or totals.
  async function displayOffers(tenantId: string, rows: Quote[]): Promise<Quote[]> {
    const pending = rows.filter(row => row.dealId && ['SENT', 'VIEWED'].includes(row.status));
    if (!pending.length) return rows;
    const winners = await prisma.quote.findMany({
      where: { tenantId, dealId: { in: pending.map(row => row.dealId!) },
        status: { in: ['ACCEPTED', 'SIGNED', 'CONVERTED'] } },
      select: { dealId: true },
    });
    const closed = new Set(winners.map(row => row.dealId));
    return rows.map(row => pending.includes(row) && closed.has(row.dealId) ? { ...row, status: 'SUPERSEDED' } : row);
  }

  async function loadOrThrow(tenantId: string, id: string): Promise<Quote> {
    const row = await prisma.quote.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundError('Quote', id);
    return row;
  }

  return {
    async listQuotes(
      tenantId: string,
      filters: QuoteListFilters,
      pagination: ListPagination
    ): Promise<PaginatedResult<Quote>> {
      const where = buildWhere(tenantId, filters);
      const { page, limit, sortDir } = pagination;
      const [total, rows] = await Promise.all([
        prisma.quote.count({ where }),
        prisma.quote.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: [{ createdAt: sortDir }, { id: 'asc' }],
        }),
      ]);
      return toPaginatedResult(await displayOffers(tenantId, rows), total, page, limit);
    },

    async getQuoteById(
      tenantId: string,
      id: string
    ): Promise<QuoteWithLineItems> {
      return (await displayOffers(tenantId, [await loadOrThrow(tenantId, id)]))[0]!;
    },

    /**
     * Persists a priced quote atomically. Accepts the `CpqPricingResult`
     * emitted by `CpqPricingEngine.calculate()` and the client-submitted
     * `CreateQuoteInput`. The quote starts in `DRAFT` and records
     * `approvalRequired` from the pricing result so downstream approval
     * routing can enforce it.
     */
    async createQuote(
      tenantId: string,
      data: ContactLinkedCreateQuoteInput,
      pricingResult: CpqPricingResultEx
    ): Promise<Quote> {
      checkDocumentCurrency(data.currency);
      if (pricingResult.items.length === 0) {
        throw new BusinessRuleError('Quote must include at least one line item');
      }
      const review = await evaluateQuotePricing(prisma, tenantId, data.currency, pricingResult, data.items);
      const supplied = fields(data.customFields);
      if (review.priceReview && supplied.priceReview !== review.priceReview) {
        throw new BusinessRuleError('Review and acknowledge the recalculated unit prices before saving.');
      }
      if (supplied.policyVersion && supplied.policyVersion !== review.policy.policyVersion) {
        throw new BusinessRuleError('Pricing or approval policy changed. Recalculate before saving.');
      }
      const costSnapshot = data.serviceTicketId ? await snapshotServiceCosts(prisma, tenantId, data.currency, pricingResult) : undefined;
      const quoteNumber = await generateQuoteNumber(prisma, tenantId);
      const expiry = data.validUntil
        ? new Date(data.validUntil)
        : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      assertFutureDate(expiry, 'Quote expiry date');

      // RR-H7: derive the persisted money from the line items via the single
      // canonical helper so `subtotal` is GROSS and `total = subtotal − discount
      // + tax` holds exactly once (the CPQ engine's own `subtotal` is net-of-
      // discount and must not be stored as-is).
      const { totals, policy, approvalRequired: needsApproval, requiredApprovalLevel: requiredLevel } = review;
      // Templates: inherit boilerplate terms / payment terms / notes.
      const tpl = await applyTemplateDefaults(prisma, tenantId, data.templateId, {
        terms: data.terms,
        paymentTerms: data.paymentTerms,
        notes: data.notes,
      });

      try {
        const insert = (db: Pick<FinancePrisma, 'quote'>) => db.quote.create({
          data: {
              tenantId,
              ...(data.serviceTicketId && { serviceEstimate: { create: {
                ...(costSnapshot && { costSnapshot }),
                ...(data.deskSource && { deskSource: data.deskSource, coverageRevision: data.coverageRevision }),
                ticketId: data.serviceTicketId, accountId: data.accountId, requestedById: data.requestedById ?? data.ownerId,
              } } }),
              dealId: data.dealId,
              accountId: data.accountId,
              contactId: data.contactId ?? null,
              ownerId: data.ownerId,
              quoteNumber,
              name: data.name,
              rfqId: data.rfqId ?? null,
              templateId: data.templateId ?? null,
              status: needsApproval ? 'PENDING_APPROVAL' : 'DRAFT',
              requiredApprovalLevel: requiredLevel,
              approvalLevel: 0,
              currency: data.currency,
              subtotal: toPrismaDecimal(totals.subtotal),
              discountAmount: toPrismaDecimal(totals.discountAmount),
              taxAmount: toPrismaDecimal(totals.taxAmount),
              total: toPrismaDecimal(totals.total),
              validUntil: expiry,
              expiresAt: expiry,
              approvalRequired: needsApproval,
              approvalStatus: needsApproval ? 'PENDING' : null,
              // ── Flagship CPQ columns (features 1–3) ─────────────────────
              // All optional / null-safe: absent inputs leave columns null.
              priceBookId: pricingResult.priceBookId ?? data.priceBookId ?? null,
              marginTotal:
                pricingResult.marginTotal !== undefined
                  ? toPrismaDecimal(Number(new Prisma.Decimal(pricingResult.marginTotal).toFixed(precision(data.currency))))
                  : null,
              baseCurrency: pricingResult.baseCurrency ?? null,
              exchangeRate:
                pricingResult.exchangeRate !== undefined
                  ? toPrismaDecimal(pricingResult.exchangeRate)
                  : null,
              baseTotal:
                pricingResult.baseTotal !== undefined
                  ? toPrismaDecimal(pricingResult.baseTotal)
                  : null,
              paymentTerms: tpl.paymentTerms ?? null,
              terms: tpl.terms ?? null,
              notes: tpl.notes ?? null,
              appliedPromos: data.appliedPromos,
              lineItems: pricingResult.items as unknown as Prisma.InputJsonValue,
              pricingBreakdown: {
                ...policy, reason: data.discountRequest?.reasonNotes ?? 'Quote review',
                appliedRules: pricingResult.appliedRules,
                floorPriceWarnings: pricingResult.floorPriceWarnings,
                approvalReasons: review.approvalReasons,
                discrepancies: review.discrepancies, priceReview: review.priceReview,
                priceReviewedBy: review.priceReview ? data.requestedById ?? data.ownerId : null,
                // What happened to the base-currency figures, recorded rather than
                // inferred: a quote whose pair has no rate carries no base total,
                // and any base-currency total must be able to count it as excluded
                // and say why instead of quietly summing fewer quotes.
                baseConversion: pricingResult.missingBaseRate
                  ? {
                      status: 'missing-rate',
                      from: pricingResult.missingBaseRate.from,
                      to: pricingResult.missingBaseRate.to,
                    }
                  : pricingResult.baseCurrency
                    ? {
                        status: 'converted',
                        baseCurrency: pricingResult.baseCurrency,
                        rate: pricingResult.exchangeRate ?? null,
                      }
                    : { status: 'not-applicable' },
              } as Prisma.InputJsonValue,
            customFields: data.customFields as Prisma.InputJsonValue,
          },
        });

        // Guard the RFQ version in the same transaction as quote, lines and
        // revision. A concurrent conversion or cancellation rolls it all back.
        const sourceId = data.rfqId;
        const created = sourceId ? await prisma.$transaction(async tx => {
          const quote = await insert(tx);
          const claim = await tx.rFQ.updateMany({
            where: { tenantId, id: sourceId, dealId: data.dealId, accountId: data.accountId, currency: data.currency,
              deletedAt: null, convertedQuoteId: null, status: { in: ['REVIEWING', 'RESPONDED'] },
              updatedAt: data.sourceRfqUpdatedAt },
            data: { status: 'CONVERTED', convertedQuoteId: quote.id },
          });
          if (claim.count !== 1) throw new ConflictError('RFQ', 'source changed or was already converted');
          await persistQuoteArtifacts(prisma, tenantId, quote, 'quote.created', data.ownerId, pricingResult, tx);
          return quote;
        }) : await insert(prisma);
        if (!data.rfqId) {
          await persistQuoteArtifacts(prisma, tenantId, created, 'quote.created', data.ownerId, pricingResult);
        }

        // A proposed deeper discount gets its own request first. Only the
        // resulting repriced revision may enter final quote approval.
        const deeper = pricingResult.approvalRequired && data.discountRequest &&
          data.discountRequest.requestedDiscountPercent > policy.metrics.discountPct;
        if (created.approvalRequired && !deeper) {
          return dispatchPendingQuote(prisma, tenantId, created, data.requestedById ?? data.ownerId);
        }
        return created;
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          throw new ConflictError('Quote', data.serviceTicketId ? 'ticket already linked to an estimate' : 'quoteNumber');
        }
        throw err;
      }
    },

    async updateQuote(
      tenantId: string,
      id: string,
      data: UpdateQuoteInput & { contactId?: string }, requestedBy?: string
    ): Promise<Quote> {
      const existing = await loadOrThrow(tenantId, id);
      assertInStatus(existing, ['DRAFT', 'REJECTED'], 'update');

      const updateData: Prisma.QuoteUpdateInput = {
        version: { increment: 1 },
      };
      if (existing.status === 'REJECTED') {
        if (!data.name?.trim()) throw new BusinessRuleError('Start a named draft revision before changing rejected pricing.');
        Object.assign(updateData, { status: 'DRAFT', approvedById: null, approvedAt: null,
          rejectedAt: null, approvalStatus: null, sentAt: null, viewedAt: null });
      }
      if (data.contactId && data.contactId !== existing.contactId) {
        if (await prisma.serviceEstimate.findFirst({ where: { tenantId, quoteId: id }, select: { id: true } })) {
          throw new BusinessRuleError('Service estimates keep their verified buyer.');
        }
        const { data: contact } = await callInternalService<{ data?: { id: string; accountId: string } }>({
          service: 'crm-service', tenantId, baseUrl: process.env.CRM_SERVICE_URL ?? 'http://localhost:3001',
          path: '/api/v1/internal/contacts/' + encodeURIComponent(data.contactId), timeoutMs: 2500,
        });
        if (contact?.id !== data.contactId || contact.accountId !== existing.accountId) {
          throw new BusinessRuleError('Choose an active buyer on the quote account.');
        }
        updateData.contactId = data.contactId;
      }
      if (data.name !== undefined) updateData.name = data.name;
      if (data.validUntil !== undefined) {
        const dt = data.validUntil === null ? null : new Date(data.validUntil);
        // null explicitly CLEARS the expiry — only a real date must be in the future.
        if (dt !== null) assertFutureDate(dt, 'Quote expiry date');
        updateData.validUntil = dt;
        updateData.expiresAt = dt;
      }
      if (data.terms !== undefined) updateData.terms = data.terms;
      if (data.notes !== undefined) updateData.notes = data.notes;
      if (data.customFields !== undefined) {
        const persisted = fields(existing.customFields);
        if ('legalEntityId' in data.customFields && data.customFields.legalEntityId !== persisted.legalEntityId) {
          throw new BusinessRuleError('Create a new priced quote to change the legal entity.');
        }
        updateData.customFields = { ...persisted, ...data.customFields } as Prisma.InputJsonValue;
      }
      const repriced = data.discountAmount === undefined ? null :
        await repriceDiscount(prisma, tenantId, existing, String(data.discountAmount));
      const submit = !!repriced?.approvalRequired;
      if (repriced) Object.assign(updateData, repriced, submit ? { status: 'PENDING_APPROVAL', approvalStatus: 'PENDING' } : {});
      const updated = await prisma.$transaction(async tx => {
        const row = await tx.quote.update({
          where: { id, tenantId, version: existing.version, status: existing.status }, data: updateData,
        });
        if (repriced) await replaceQuoteLines(tx, row);
        await tx.quoteRevision.create({ data: {
          tenantId, quoteId: id, version: row.version, reason: 'quote.updated', status: row.status,
          createdById: requestedBy, snapshot: quoteSnapshot(row),
        } });
        return row;
      });
      return submit ? dispatchPendingQuote(prisma, tenantId, updated, requestedBy ?? existing.ownerId) : updated;
    },

    async sendQuote(tenantId: string, id: string, approvedVersion?: number, packageId?: string): Promise<Quote> {
      const existing = await loadOrThrow(tenantId, id);
      assertInStatus(existing, ['DRAFT', 'APPROVED'], 'send');
      checkDocumentCurrency(existing.currency);
      const now = new Date();
      await verifyQuoteRelease(prisma, tenantId, existing, now);
      const updated = await prisma.$transaction(async tx => {
        await requireOpenDeal(tx, existing);
        return tx.quote.update({
          where: { id, tenantId, version: approvedVersion ?? existing.version, status: existing.status },
          data: {
            status: 'SENT',
            sentAt: now,
            ...(packageId && { customFields: { ...fields(existing.customFields),
              deliveryPackage: { documentId: packageId, quoteVersion: existing.version },
            } as Prisma.InputJsonObject }),
            version: { increment: 1 },
          },
        });
      });
      await persistQuoteArtifacts(prisma, tenantId, updated, 'quote.sent');

      return updated;
    },

    /**
     * View-tracking: idempotently flips a quote SENT → VIEWED and stamps
     * `viewedAt` the first time a shared portal link is opened. Only transitions
     * from SENT (so an already-VIEWED/ACCEPTED/etc. quote is returned unchanged
     * and repeated views are a no-op). Returns the (possibly unchanged) quote.
     */
    async markQuoteViewed(tenantId: string, id: string): Promise<Quote> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status !== 'SENT') {
        return existing;
      }
      const updated = await prisma.quote.update({
        where: { id, tenantId, version: existing.version, status: 'SENT' },
        data: {
          status: 'VIEWED',
          viewedAt: new Date(),
          version: { increment: 1 },
        },
      });
      await persistQuoteArtifacts(prisma, tenantId, updated, 'quote.viewed');
      return updated;
    },

    async acceptQuote(tenantId: string, id: string, expectedVersion?: number): Promise<Quote> {
      const existing = await loadOrThrow(tenantId, id);
      assertInStatus(existing, ['SENT', 'VIEWED'], 'accept');
      await verifyQuoteRelease(prisma, tenantId, existing, new Date());
      if (expectedVersion !== undefined && existing.version !== expectedVersion) {
        throw new ConflictError('Quote', 'version');
      }

      const evidence = await deliveredPackage(prisma, tenantId, existing);
      const pending = await prisma.quoteESignEnvelope.findFirst({ where: {
        tenantId, quoteId: id, status: { in: ['SENT', 'VIEWED'] },
      } });
      if (pending) throw new BusinessRuleError('Complete or void the pending signature request before accepting.');
      const now = new Date();
      return prisma.$transaction(async tx => {
        await guardDealAcceptance(tx, existing);
        const row = await tx.quote.update({
          where: { id, tenantId, version: existing.version, status: existing.status },
          data: {
            customFields: { ...fields(existing.customFields), acceptance: evidence } as Prisma.InputJsonObject,
            status: 'ACCEPTED', acceptedAt: now, version: { increment: 1 },
          },
        });
        await tx.quoteRevision.create({ data: { tenantId, quoteId:id, version:row.version,
          status:row.status, reason:'quote.accepted', snapshot:quoteSnapshot(row),createdById:row.ownerId } });
        return row;
      });
    },

    async rejectQuote(
      tenantId: string,
      id: string,
      reason: string,
      expectedVersion?: number
    ): Promise<Quote> {
      const existing = await loadOrThrow(tenantId, id);
      assertInStatus(existing, ['SENT', 'VIEWED'], 'reject');
      if (expectedVersion !== undefined && existing.version !== expectedVersion) {
        throw new ConflictError('Quote', 'version');
      }

      const now = new Date();
      const updated = await prisma.quote.update({
        where: { id, tenantId, version: existing.version, status: existing.status },
        data: {
          status: 'REJECTED',
          rejectedAt: now,
          rejectionReason: reason,
          version: { increment: 1 },
        },
      });
      await persistQuoteArtifacts(prisma, tenantId, updated, 'quote.rejected');

      return updated;
    },

    /**
     * Deprecated: quote expiry is an authoritative CPQ lifecycle transition.
     * Call commercialRecords.expireQuotes(...) so each quote receives its own
     * transition ledger row, audit metadata, and outbox event.
     */
    async expireQuotes(tenantId: string): Promise<number> {
      void tenantId;
      throw new BusinessRuleError('Quote expiry moved to finance CPQ transition authority');
    },

    async duplicateQuote(tenantId: string, id: string): Promise<Quote> {
      const existing = await loadOrThrow(tenantId, id);
      checkDocumentCurrency(existing.currency);
      if (await prisma.serviceEstimate.findFirst({ where: { tenantId, quoteId: id }, select: { id: true } })) {
        throw new BusinessRuleError('A linked service estimate cannot be copied into an unverified quote.');
      }
      const newNumber = await generateQuoteNumber(prisma, tenantId);
      const duplicated = await prisma.quote.create({
        data: {
          tenantId,
          dealId: existing.dealId,
          accountId: existing.accountId,
          contactId: existing.contactId,
          ownerId: existing.ownerId,
          quoteNumber: newNumber,
          name: `${existing.name} (Copy)`,
          status: 'DRAFT',
          currency: existing.currency,
          subtotal: existing.subtotal,
          discountAmount: existing.discountAmount,
          taxAmount: existing.taxAmount,
          total: existing.total,
          validUntil: existing.validUntil,
          expiresAt: existing.expiresAt,
          approvalRequired: existing.approvalRequired,
          requiredApprovalLevel: existing.requiredApprovalLevel,
          priceBookId: existing.priceBookId, marginTotal: existing.marginTotal,
          baseCurrency: existing.baseCurrency, baseTotal: existing.baseTotal, exchangeRate: existing.exchangeRate,
          paymentTerms: existing.paymentTerms,
          terms: existing.terms,
          notes: existing.notes,
          appliedPromos: existing.appliedPromos,
          lineItems: existing.lineItems as Prisma.InputJsonValue,
          pricingBreakdown: { ...fields(existing.pricingBreakdown), approvalRequestId: null,
            approvalVersion: null, approvedDecision: null, discountRequestId: null } as Prisma.InputJsonValue,
          customFields: { ...fields(existing.customFields), deliveryPackage: null, acceptance: null } as Prisma.InputJsonValue,
          version: 1,
        },
      });
      const pricingLike: CpqPricingResult = {
        items: Array.isArray(existing.lineItems)
          ? (existing.lineItems as unknown as CpqPricingResult['items'])
          : [],
        subtotal: Number(existing.subtotal),
        discountTotal: Number(existing.discountAmount),
        taxTotal: Number(existing.taxAmount),
        total: Number(existing.total),
        appliedRules: [],
        floorPriceWarnings: [],
        approvalRequired: existing.approvalRequired,
        approvalReasons: [],
      };
      await persistQuoteArtifacts(
        prisma,
        tenantId,
        duplicated,
        'quote.duplicated',
        existing.ownerId,
        pricingLike
      );
      return duplicated;
    },

    async voidQuote(
      tenantId: string,
      id: string,
      reason: string
    ): Promise<Quote> {
      const existing = await loadOrThrow(tenantId, id);
      assertInStatus(existing, ['DRAFT', 'SENT', 'VIEWED'], 'void');

      const now = new Date();
      const updated = await prisma.quote.update({
        where: { id, tenantId, version: existing.version, status: existing.status },
        data: {
          status: 'VOID',
          voidedAt: now,
          voidReason: reason,
          // Archive-on-terminal: voided quotes leave the hot list.
          archivedAt: now,
          version: { increment: 1 },
        },
      });
      await persistQuoteArtifacts(prisma, tenantId, updated, 'quote.voided');

      return updated;
    },

    /**
     * Supersede-on-terminal: marks a quote as replaced by a newer revision or
     * version. Sets status → SUPERSEDED, stamps `archivedAt`, and records the
     * replacing quote id in `supersededById`. Only non-terminal quotes can be
     * superseded; already-archived quotes are returned unchanged (idempotent).
     */
    async supersedeQuote(
      tenantId: string,
      id: string,
      supersededById?: string | null
    ): Promise<Quote> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.archivedAt) return existing;
      const now = new Date();
      const updated = await prisma.quote.update({
        where: { id, tenantId, version: existing.version },
        data: {
          status: 'SUPERSEDED',
          archivedAt: now,
          supersededById: supersededById ?? null,
          version: { increment: 1 },
        },
      });
      await persistQuoteArtifacts(prisma, tenantId, updated, 'quote.superseded');
      return updated;
    },

    /**
     * Lists archived quotes (terminal: expired / voided / superseded) — the
     * complement of `listQuotes`, which filters them out. Paginated,
     * tenant-scoped; supports the same optional filters.
     */
    async listArchivedQuotes(
      tenantId: string,
      filters: QuoteListFilters,
      pagination: ListPagination
    ): Promise<PaginatedResult<Quote>> {
      const where: Prisma.QuoteWhereInput = { tenantId, archivedAt: { not: null } };
      if (filters.dealId) where.dealId = filters.dealId;
      if (filters.accountId) where.accountId = filters.accountId;
      if (filters.contactId) where.contactId = filters.contactId;
      if (filters.ownerId) where.ownerId = filters.ownerId;
      if (filters.owners) where.AND = { ownerId: { in: filters.owners } };
      if (filters.status) where.status = filters.status;
      const { page, limit, sortDir } = pagination;
      const [total, rows] = await Promise.all([
        prisma.quote.count({ where }),
        prisma.quote.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: [{ createdAt: sortDir }, { id: 'asc' }],
        }),
      ]);
      return toPaginatedResult(rows, total, page, limit);
    },

    /**
     * Restores an archived quote by clearing `archivedAt` and moving it back to
     * a sane, editable status (`DRAFT`). Only archived quotes can be restored.
     * Terminal business fields (voidedAt/voidReason) are cleared so the quote is
     * genuinely usable again; supersededById is cleared too.
     */
    async restoreQuote(tenantId: string, id: string): Promise<Quote> {
      const existing = await loadOrThrow(tenantId, id);
      if (!existing.archivedAt) {
        throw new BusinessRuleError('Only archived quotes can be restored');
      }
      const updated = await prisma.quote.update({
        where: { id, tenantId, version: existing.version },
        data: {
          status: 'DRAFT',
          approvalLevel: 0, approvalStatus: null, approvedAt: null, approvedById: null,
          sentAt: null, viewedAt: null, acceptedAt: null, rejectedAt: null, rejectionReason: null,
          pricingBreakdown: { ...fields(existing.pricingBreakdown), approvalRequestId: null,
            approvalVersion: null, approvedDecision: null, discountRequestId: null } as Prisma.InputJsonValue,
          customFields: { ...fields(existing.customFields), deliveryPackage: null, acceptance: null } as Prisma.InputJsonValue,
          eSignEnvelopes: { updateMany: { where: { tenantId, status: { in: ['DRAFT', 'SENT', 'VIEWED'] } },
            data: { status: 'VOIDED' } } },
          archivedAt: null,
          supersededById: null,
          voidedAt: null,
          voidReason: null,
          version: { increment: 1 },
        },
      });
      await persistQuoteArtifacts(prisma, tenantId, updated, 'quote.restored');
      return updated;
    },
  };
}

export type QuotesService = ReturnType<typeof createQuotesService>;
