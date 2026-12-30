import { generatePDF } from '../lib/pdf-generator.js';
import { packageEvidence, verifyRecipient } from '../services/quote-package.js';
import { precision } from '../lib/settlement-engine.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { commerceSnapshot, commerceStep, approvalBody } from '../use-cases/whatsapp-commerce.js';
import { createInvoicesService } from '../services/invoices.service.js';
/**
 * Internal, account-scoped read/accept surface consumed by portal-service.
 *
 * A logged-in PortalUser is bound to a single `accountId`. portal-service calls
 * these endpoints with `x-service-token: $INTERNAL_SERVICE_TOKEN` + `x-tenant-id`
 * to render the customer's quotes / orders / invoices and to accept a quote.
 *
 * Trust model (mirrors finance-service `verifyServiceToken`): every route
 * self-verifies `x-service-token` against `INTERNAL_SERVICE_TOKEN` (401 otherwise)
 * and derives `tenantId` from the `x-tenant-id` header (400 if empty). Every read
 * is scoped by BOTH tenantId AND the path `accountId` — an accountId is never
 * trusted without also pinning tenantId — so a portal caller can only ever reach
 * one account's rows within one tenant.
 *
 * Customer-safe projection: internal margin/cost columns (`marginTotal`,
 * `pricingBreakdown`) are NEVER selected. Persisted CPQ line items carry only
 * customer-facing pricing (list/unit price, discount, tax, totals) — no per-line
 * cost/margin — so they are returned as-is.
 *
 * Routes live under `/api/v1/internal/...` so the shared bootstrap's
 * `isInternalServiceRoute` bypasses the end-user JWT preHandler for
 * service-token callers and seeds tenant ALS from `x-tenant-id`.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { EngineContext } from '@nexus/domain-core';
import type { NexusProducer } from '@nexus/kafka';
import { CpqPricingEngine } from '../cpq/pricing-engine.js';
import { checkDiscountApproval } from '../lib/discount-approval.js';
import type { FinancePrisma } from '../prisma.js';
import { createDiscountRequestsService } from '../services/discount-requests.service.js';
import { balances } from '../services/withholding.service.js';
import { createQuotesService } from '../services/quotes.service.js';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';
import { currentInternalServiceToken, enterTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
});

/**
 * Customer-safe column projections. Deliberately OMIT internal-only fields:
 *   Quote:   marginTotal, pricingBreakdown (cost/margin), ownerId, dealId,
 *            approval*, priceBookId, rfqId, acceptanceToken, vendor/buyerTaxReg,
 *            appliedPromos, customFields.
 *   Order:   ownerId, dealId, customFields.
 *   Invoice: notes, subscriptionId, contractId, customFields.
 */
const QUOTE_SAFE_SELECT = {
  id: true,
  quoteNumber: true,
  name: true,
  accountId: true,
  contactId: true,
  status: true,
  currency: true,
  subtotal: true,
  discountAmount: true,
  taxAmount: true,
  total: true,
  validUntil: true,
  expiresAt: true,
  sentAt: true,
  viewedAt: true,
  acceptedAt: true,
  rejectedAt: true,
  paymentTerms: true,
  terms: true,
  notes: true,
  lineItems: true,
  dueDate: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

const ORDER_SAFE_SELECT = {
  id: true,
  orderNumber: true,
  name: true,
  accountId: true,
  contactId: true,
  quoteId: true,
  status: true,
  currency: true,
  subtotal: true,
  taxAmount: true,
  discountAmount: true,
  total: true,
  orderedAt: true,
  expectedFulfillmentAt: true,
  fulfilledAt: true,
  cancelledAt: true,
  lineItems: true,
  createdAt: true,
  updatedAt: true,
} as const;

const INVOICE_SAFE_SELECT = {
  id: true,
  invoiceNumber: true,
  accountId: true,
  orderId: true,
  quoteId: true,
  status: true,
  currency: true,
  subtotal: true,
  taxAmount: true,
  discountAmount: true,
  total: true,
  dueDate: true,
  paidAt: true,
  creditedAmount: true,
  paidAmount: true,
  withholdingAmount: true,
  pendingChequeAmount: true,
  lineItems: true,
  createdAt: true,
  updatedAt: true,
} as const;

function verifyServiceToken(req: FastifyRequest): boolean {
  return verifyInternalServiceToken(req.headers['x-service-token']);
}

function unauthorized(reply: FastifyReply, requestId: string) {
  return reply
    .code(401)
    .send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId } });
}

function badRequest(reply: FastifyReply, requestId: string, message: string) {
  return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message, requestId } });
}

function notFound(reply: FastifyReply, requestId: string, entity: string) {
  return reply
    .code(404)
    .send({ success: false, error: { code: 'NOT_FOUND', message: `${entity} not found`, requestId } });
}

function tenantIdFromHeader(req: FastifyRequest): string {
  const raw = req.headers['x-tenant-id'];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : '';
}

/** Coerce a Prisma Decimal (or nullish) into a plain JSON number. */
function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value as never);
  return Number.isFinite(n) ? n : null;
}

/** System EngineContext for a service-token accept (no end-user JWT). */
function systemContext(req: FastifyRequest, tenantId: string, correlationId: string): EngineContext {
  return {
    audit: {
      actor: { userId: 'portal', tenantId, roles: ['system'], permissions: ['*'] },
      requestId: req.id,
      correlationId,
      source: 'system',
    },
    now: new Date(),
  };
}

type QuoteRow = Record<string, unknown>;

function serializeQuote(q: QuoteRow) {
  return {
    id: q.id,
    quoteNumber: q.quoteNumber,
    name: q.name,
    accountId: q.accountId,
    contactId: q.contactId ?? null,
    status: q.status,
    currency: q.currency,
    subtotal: num(q.subtotal),
    discountAmount: num(q.discountAmount),
    taxAmount: num(q.taxAmount),
    total: num(q.total),
    validUntil: q.validUntil ?? null,
    expiresAt: q.expiresAt ?? null,
    sentAt: q.sentAt ?? null,
    viewedAt: q.viewedAt ?? null,
    acceptedAt: q.acceptedAt ?? null,
    rejectedAt: q.rejectedAt ?? null,
    paymentTerms: q.paymentTerms ?? null,
    terms: q.terms ?? null,
    notes: q.notes ?? null,
    lineItems: q.lineItems ?? [],
    dueDate: q.dueDate ?? null,
    version: q.version,
    createdAt: q.createdAt,
    updatedAt: q.updatedAt,
  };
}

function serializeOrder(o: QuoteRow) {
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    name: o.name,
    accountId: o.accountId,
    contactId: o.contactId ?? null,
    quoteId: o.quoteId ?? null,
    status: o.status,
    currency: o.currency,
    subtotal: num(o.subtotal),
    taxAmount: num(o.taxAmount),
    discountAmount: num(o.discountAmount),
    total: num(o.total),
    orderedAt: o.orderedAt ?? null,
    expectedFulfillmentAt: o.expectedFulfillmentAt ?? null,
    fulfilledAt: o.fulfilledAt ?? null,
    cancelledAt: o.cancelledAt ?? null,
    lineItems: o.lineItems ?? [],
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

function serializeInvoice(i: QuoteRow) {
  return {
    id: i.id,
    invoiceNumber: i.invoiceNumber,
    accountId: i.accountId,
    orderId: i.orderId ?? null,
    quoteId: i.quoteId ?? null,
    status: i.status,
    currency: i.currency,
    subtotal: num(i.subtotal),
    taxAmount: num(i.taxAmount),
    discountAmount: num(i.discountAmount),
    total: num(i.total),
    dueDate: i.dueDate ?? null,
    paidAt: i.paidAt ?? null,
    creditedAmount: num(i.creditedAmount), paidAmount: num(i.paidAmount),
    ...balances({
      status: String(i.status), total: String(i.total), creditedAmount: String(i.creditedAmount ?? 0), paidAmount: i.paidAmount == null ? null : String(i.paidAmount),
      taxAmount: String(i.taxAmount ?? 0), withholdingAmount: String(i.withholdingAmount ?? 0),
      pendingChequeAmount: String(i.pendingChequeAmount ?? 0),
    }),
    lineItems: i.lineItems ?? [],
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
  };
}

export async function registerInternalPortalRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma,
  producer: NexusProducer
): Promise<void> {
  const commercial = createCommercialRecordsUseCase({
    prisma,
    producer,
    quotes: createQuotesService(prisma, producer),
    discountRequests: createDiscountRequestsService(prisma, producer),
    pricingEngine: new CpqPricingEngine(prisma),
    checkDiscountApproval,
  });

  await app.register(
    async (r) => {
      // Bind the tenant for the whole request, once the caller is authenticated.
      //
      // The handlers below each verify the internal service token themselves and
      // answer 401 - that stays where it is. What none of them did was put a tenant
      // in scope, and finance-service's client is the tenant-scoped one, so every
      // internal call that touched a tenant row answered 500 'ran with no tenant in
      // scope'. The token authenticates the CALLER; it says nothing about which
      // tenant the work belongs to, and that is what this reads.
      //
      // `enterTenantScope` is the request-path seeder: it enters the scope for the
      // rest of this request's async context, so the handler and everything it
      // awaits run bound. A hook that runs for an unauthenticated caller binds
      // nothing, and the handler still answers 401 before it touches a row.
      r.addHook('preHandler', async (request) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) return;
        const tenantId = tenantIdFromHeader(request);
        if (tenantId) enterTenantScope({ tenantId });
      });

      // The mail worker can only request the package pinned at send time.
      // The public adapter forwards a signed download grant, never a document selector.
      r.get('/internal/quote-delivery/:id', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
        const quote = await prisma.quote.findFirst({ where: { id, tenantId, archivedAt: null, supersededById: null,
          status: { in: ['SENT', 'VIEWED', 'ACCEPTED'] } } });
        const binding = (quote?.customFields as { deliveryPackage?: { documentId: string; quoteVersion: number } } | null)?.deliveryPackage;
        if (!quote?.sentAt || !quote.contactId || !binding?.documentId || !Number.isInteger(binding.quoteVersion)) {
          return notFound(reply, req.id, 'Sent package');
        }
        const expiry = new Date(Math.min(quote.expiresAt?.getTime() ?? Infinity, quote.validUntil?.getTime() ?? Infinity,
          quote.sentAt.getTime() + 14 * 86400000));
        if (expiry.getTime() <= Date.now()) return notFound(reply, req.id, 'Sent package');
        const document = await prisma.quoteDocument.findFirst({ where: {
          id: binding.documentId, tenantId, quoteId: id, status: 'RENDERED',
        } });
        const offset = quote.version - binding.quoteVersion;
        const validRevision = quote.status === 'SENT' ? offset === 1 : quote.status === 'VIEWED' ? offset === 2 :
          quote.status === 'ACCEPTED' && (offset === 2 || offset === 3);
        if (!document?.contentBase64 || !validRevision) return notFound(reply, req.id, 'Sent package');
        try { packageEvidence(quote, document, binding.quoteVersion); }
        catch { return notFound(reply, req.id, 'Sent package'); }
        let secret: string;
        try { secret = currentInternalServiceToken(); } catch { return unauthorized(reply, req.id); }
        const signature = createHmac('sha256', secret).update(JSON.stringify([
          'customer-quote-package-v1', tenantId, id, document.id, document.checksum, binding.quoteVersion,
          quote.contactId, quote.currency, quote.total.toString(), expiry.getTime(),
        ])).digest('base64url');
        const grant = req.headers['x-package-grant'];
        if (grant !== undefined) {
          if (typeof grant !== 'string' || Buffer.byteLength(grant) !== signature.length ||
              !timingSafeEqual(Buffer.from(grant), Buffer.from(signature))) return unauthorized(reply, req.id);
          return reply.type('application/octet-stream')
            .header('Content-Disposition', 'attachment; filename="quote-v' + binding.quoteVersion + '.' + document.format.toLowerCase() + '"')
            .send(Buffer.from(document.contentBase64, 'base64'));
        }
        return { success: true, data: { quoteNumber: quote.quoteNumber, contactId: quote.contactId, accountId: quote.accountId,
          currency: quote.currency, total: quote.total.toFixed(precision(quote.currency)), signature, ...binding } };
      });

      r.get('/internal/whatsapp/quotes/:id', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
        return { success: true, data: await commerceSnapshot(prisma, tenantId, id) };
      });
      r.post('/internal/whatsapp/quotes/:id/:step', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { id, step } = z.object({
          id: z.string().min(1), step: z.enum(['approve', 'clear', 'link']),
        }).parse(req.params);
        const input = approvalBody.parse(req.body);
        const ctx = systemContext(req, tenantId, input.quoteHash);
        const data = await commerceStep(prisma, commercial, createInvoicesService(prisma, producer), ctx, id, step, input);
        return { success: true, data };
      });

      // ── Account-scoped lists ───────────────────────────────────────────────
      r.get('/internal/accounts/:accountId/quotes', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { accountId } = req.params as { accountId: string };
        if (!accountId) return badRequest(reply, req.id, 'accountId is required');
        const q = ListQuerySchema.safeParse(req.query);
        if (!q.success) return badRequest(reply, req.id, 'Invalid pagination');

        const rows = await prisma.quote.findMany({
          where: { tenantId, accountId },
          select: QUOTE_SAFE_SELECT,
          orderBy: { createdAt: 'desc' },
          take: q.data.limit,
          skip: q.data.offset,
        });
        return reply.send({ success: true, data: rows.map((row) => serializeQuote(row as QuoteRow)) });
      });

      r.get('/internal/accounts/:accountId/orders', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { accountId } = req.params as { accountId: string };
        if (!accountId) return badRequest(reply, req.id, 'accountId is required');
        const q = ListQuerySchema.safeParse(req.query);
        if (!q.success) return badRequest(reply, req.id, 'Invalid pagination');

        const rows = await prisma.salesOrder.findMany({
          where: { tenantId, accountId },
          select: ORDER_SAFE_SELECT,
          orderBy: { createdAt: 'desc' },
          take: q.data.limit,
          skip: q.data.offset,
        });
        return reply.send({ success: true, data: rows.map((row) => serializeOrder(row as QuoteRow)) });
      });

      r.get('/internal/accounts/:accountId/invoices', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { accountId } = req.params as { accountId: string };
        if (!accountId) return badRequest(reply, req.id, 'accountId is required');
        const q = ListQuerySchema.safeParse(req.query);
        if (!q.success) return badRequest(reply, req.id, 'Invalid pagination');

        const rows = await prisma.invoice.findMany({
          where: { tenantId, accountId },
          select: INVOICE_SAFE_SELECT,
          orderBy: { createdAt: 'desc' },
          take: q.data.limit,
          skip: q.data.offset,
        });
        return reply.send({ success: true, data: rows.map((row) => serializeInvoice(row as QuoteRow)) });
      });

      // ── Single quote (portal does an ownership check on data.accountId) ─────
      r.get('/internal/quotes/:id', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { id } = req.params as { id: string };
        if (!id) return badRequest(reply, req.id, 'quote id is required');

        // Only the immutable package originally delivered at the token's pinned
        // revision is eligible, including after conversion to an order.
        const { pdfVersion } = z.object({ pdfVersion: z.coerce.number().int().positive().optional() }).parse(req.query);
        if (pdfVersion) {
          const sent = await prisma.quote.findFirst({ where: { id, tenantId, archivedAt: null, supersededById: null } });
          const binding = (sent?.customFields as { deliveryPackage?: { documentId: string; quoteVersion: number } } | null)?.deliveryPackage;
          if (!sent?.sentAt || !binding?.documentId || binding.quoteVersion !== pdfVersion ||
              !['SENT', 'VIEWED', 'ACCEPTED', 'CONVERTED'].includes(sent.status)) return notFound(reply, req.id, 'Sent package');
          const document = await prisma.quoteDocument.findFirst({
            where: { id: binding.documentId, tenantId, quoteId: id, status: 'RENDERED' },
          });
          if (!document?.contentBase64) return notFound(reply, req.id, 'Sent package');
          try { packageEvidence(sent, document, pdfVersion); }
          catch { return notFound(reply, req.id, 'Sent package'); }
          const pdf = document.format === 'PDF' ? Buffer.from(document.contentBase64, 'base64')
            : document.format === 'HTML' ? await generatePDF(Buffer.from(document.contentBase64, 'base64').toString('utf8'))
              : document.renderedHtml ? await generatePDF(document.renderedHtml) : null;
          if (!pdf) return notFound(reply, req.id, 'Sent PDF');
          return reply.header('Cache-Control', 'private, no-store').type('application/pdf').send(pdf);
        }
        const quote = await prisma.quote.findFirst({
          where: { id, tenantId, ownerId: z.object({ ownedBy: z.string().min(1).optional() }).parse(req.query).ownedBy },
          select: { ...QUOTE_SAFE_SELECT, dealId: true, customFields: true },
        });
        if (!quote) return notFound(reply, req.id, 'Quote');
        // A sibling may already have won while this quote still says VIEWED.
        // Never return the other offer's identity or commercial details.
        const superseded = quote.dealId && ['SENT', 'VIEWED'].includes(quote.status)
          ? await prisma.quote.findFirst({
            where: { tenantId, dealId: quote.dealId, id: { not: id },
              status: { in: ['ACCEPTED', 'SIGNED', 'CONVERTED'] } },
            select: { id: true },
          })
          : null;
        const issuerId = (quote.customFields as { legalEntityId?: unknown } | null)?.legalEntityId;
        const issuer = await prisma.legalEntity.findFirst({
          where: { tenantId, isActive: true, ...(typeof issuerId === 'string' ? { id: issuerId } : { isDefault: true }) },
          select: { legalName: true },
        });
        return reply.send({ success: true, data: { ...serializeQuote(quote as QuoteRow),
          sellerName: issuer?.legalName ?? null,
          ...((superseded || quote.status === 'SUPERSEDED') && { superseded: true }) } });
      });

      // A token recipient signs the quote only. Converting it to an order
      // remains an explicit sales action, unlike account-portal checkout.
      r.post('/internal/quotes/:id/decision', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { id } = req.params as { id: string };
        const body = z.object({
          decision: z.enum(['accept', 'reject']),
          version: z.number().int().positive(),
          reason: z.string().max(1000).optional(),
        }).safeParse(req.body);
        if (!body.success) return badRequest(reply, req.id, 'Invalid decision');
        const quote = await prisma.quote.findFirst({
          where: { tenantId, id },
          select: { status: true, version: true, validUntil: true, expiresAt: true },
        });
        if (!quote) return notFound(reply, req.id, 'Quote');
        const { decision, version, reason } = body.data;
        const expected = decision === 'accept' ? ['ACCEPTED', 'CONVERTED'] : ['REJECTED'];
        if (expected.includes(quote.status)) return reply.send({ success: true, data: { status: quote.status } });
        if (quote.version !== version || !['SENT', 'VIEWED'].includes(quote.status) ||
            [quote.expiresAt, quote.validUntil].some((date) => date && date.getTime() <= Date.now())) {
          return reply.code(409).send({ success: false, error: { code: 'QUOTE_CHANGED', message: 'Quote no longer eligible', requestId: req.id } });
        }
        const ctx = systemContext(req, tenantId, req.id);
        // The CPQ ledger rejects a failed key permanently. Only a recorded
        // failure advances the attempt, keeping concurrent retries on one key.
        const key = `portal:${id}:${version}:${decision}:`;
        const failures = await prisma.cpqTransitionLedger.count({
          where: { tenantId, entity: 'quote', entityId: id, action: decision.toUpperCase(),
            status: 'FAILED', idempotencyKey: { startsWith: key } },
        });
        const meta = { idempotencyKey: key + failures, expectedQuoteVersion: version };
        const updated = decision === 'accept'
          ? await commercial.acceptQuote(ctx, id, meta)
          : await commercial.rejectQuote(ctx, id, reason || 'Declined in the customer portal', meta);
        return reply.send({ success: true, data: { status: updated.status } });
      });

      // ── Accept (e-sign accept + convert-to-order) ──────────────────────────
      // Reuses the existing commercial use-case transitions exactly as the
      // authenticated `/quotes/:id/accept` + `CONVERT_TO_ORDER` paths do — no
      // money math or state-machine logic is re-implemented here. Idempotent:
      // re-invoking on an already-accepted/converted quote advances only the
      // remaining step (or nothing) instead of erroring.
      r.post('/internal/quotes/:id/accept', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { id } = req.params as { id: string };
        if (!id) return badRequest(reply, req.id, 'quote id is required');

        const buyer = z.object({
          accountId: z.string().min(1), contactId: z.string().min(1), email: z.string().email(),
          version: z.number().int().positive(), acceptedBy: z.string().regex(/^portal-user:.+$/),
        }).safeParse(req.body);
        if (!buyer.success) return unauthorized(reply, req.id);
        const existing = await prisma.quote.findFirst({
          where: { id, tenantId, archivedAt: null, supersededById: null,
            accountId: buyer.data.accountId, contactId: buyer.data.contactId },
        });
        if (!existing) return notFound(reply, req.id, 'Quote');
        if (existing.version !== buyer.data.version) return reply.code(409).send({ success: false, error: 'Quote changed' });
        await verifyRecipient(tenantId, existing, buyer.data.email);

        const correlationId =
          (typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id']) || req.id;
        const ctx = systemContext(req, tenantId, correlationId);

        let status = String(existing.status);
        if (!['SENT', 'VIEWED', 'ACCEPTED', 'CONVERTED'].includes(status)) {
          return reply.code(409).send({ success: false, error: 'Quote is not available for acceptance' });
        }
        // Both acceptance paths record exactly one new revision. Pin conversion
        // to that revision even if another request changes the quote meanwhile.
        const acceptedVersion = existing.version + (status === 'SENT' || status === 'VIEWED' ? 1 : 0);
        // 1) e-sign accept (SENT/VIEWED → ACCEPTED)
        if (status === 'SENT' || status === 'VIEWED') {
          const pending = await prisma.quoteESignEnvelope.findMany({
            where: { tenantId, quoteId: id, status: { in: ['SENT', 'VIEWED'] } }, take: 2,
          });
          if (pending.length > 1) return reply.code(409).send({ success: false, error: 'Reconcile duplicate envelopes' });
          if (pending[0]) {
            // A rolled-back signature leaves the envelope open. Reuse the key
            // while work is in flight and advance it only after a known failure.
            const key = `portal:${pending[0].id}:${existing.version}:sign:`;
            const failures = await prisma.cpqTransitionLedger.count({
              where: { tenantId, entity: 'quote', entityId: id, action: 'MARK_SIGNED',
                status: 'FAILED', idempotencyKey: { startsWith: key } },
            });
            await commercial.updateQuoteSignature(ctx, pending[0].id, { status: 'SIGNED' }, { idempotencyKey: key + failures }, buyer.data);
            status = 'ACCEPTED';
          } else {
            const accepted = await commercial.acceptQuote(ctx, id, { expectedQuoteVersion: buyer.data.version });
            status = String((accepted as { status?: unknown }).status ?? 'ACCEPTED');
          }
        }
        // A delayed checkout or retry can race the order automation. Only
        // return a non-cancelled order belonging to this buyer and revision.
        const findOrder = async (revision: number) => prisma.salesOrder.findFirst({
          where: {
            tenantId, quoteId: id, accountId: buyer.data.accountId, contactId: buyer.data.contactId,
            status: { not: 'CANCELLED' },
            customFields: { path: ['sourceQuoteVersion'], equals: revision },
          },
          select: { id: true, orderNumber: true },
        });
        let order;
        if (status === 'ACCEPTED') {
          const key = `portal:${id}:${acceptedVersion}:convert:`;
          const failures = await prisma.cpqTransitionLedger.count({
            where: { tenantId, entity: 'quote', entityId: id, action: 'CONVERT_TO_ORDER',
              status: 'FAILED', idempotencyKey: { startsWith: key } },
          });
          try {
            order = await commercial.convertQuoteToOrder(ctx, id, {
              expectedQuoteVersion: acceptedVersion, idempotencyKey: key + failures,
            });
          } catch (error) {
            order = await findOrder(acceptedVersion);
            if (!order) throw error;
          }
          status = 'CONVERTED';
        } else {
          order = await findOrder(existing.version - 1);
          if (!order) return reply.code(409).send({ success: false, error: 'No active order for this revision' });
        }

        return reply.send({
          success: true,
          data: {
            quoteId: id,
            status,
            orderId: order.id,
            orderNumber: order.orderNumber,
          },
        });
      });
      // ── Reject ─────────────────────────────────────────────────────────────
      // The counterpart to accept, and the reason it exists: a customer
      // rejecting a quote posted a mesh token at the user route, which needs a
      // person's JWT with QUOTES.UPDATE, so every rejection 401'd and the quote
      // stayed SENT with the customer told nothing.
      //
      // Same rules as accept: the read is by id AND tenant in one predicate, so
      // a missing or cross-tenant id is a 404 and never a 403 that confirms the
      // row exists; a missing tenant header is a 400, never a default tenant.
      r.post('/internal/quotes/:id/reject', async (req, reply) => {
        if (!verifyServiceToken(req)) return unauthorized(reply, req.id);
        const tenantId = tenantIdFromHeader(req);
        if (!tenantId) return badRequest(reply, req.id, 'x-tenant-id is required');
        const { id } = req.params as { id: string };
        if (!id) return badRequest(reply, req.id, 'quote id is required');

        const existing = await prisma.quote.findFirst({
          where: { id, tenantId },
          select: { id: true, status: true },
        });
        if (!existing) return notFound(reply, req.id, 'Quote');

        // A rejection with no reason is not a decision a customer can be held to,
        // and the transition refuses it anyway - say so here rather than letting
        // it surface as a 500 from the state machine.
        const rawReason = (req.body as { reason?: unknown } | undefined)?.reason;
        if (typeof rawReason !== 'string' || rawReason.trim().length === 0) {
          return badRequest(reply, req.id, 'a rejection reason is required');
        }

        const correlationId =
          (typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id']) || req.id;
        const ctx = systemContext(req, tenantId, correlationId);

        const rejected = await commercial.rejectQuote(ctx, id, rawReason.trim());
        return reply.send({
          success: true,
          data: {
            quoteId: id,
            status: String((rejected as { status?: unknown }).status ?? 'REJECTED'),
          },
        });
      });
    },
    { prefix: '/api/v1' }
  );
}
