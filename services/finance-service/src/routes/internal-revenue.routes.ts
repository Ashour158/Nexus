import { publicCapture, publicSend } from '../use-cases/public-revenue.js';
import { agingSnapshot, creditProfiles } from '../use-cases/credit-profile.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { EngineContext } from '@nexus/domain-core';
import type { NexusProducer } from '@nexus/kafka';
import {
  CreateInvoiceSchema,
  CreateQuoteSchema,
  PaginationSchema,
  QuoteListQuerySchema,
} from '@nexus/validation';
import { ValidationError, enterTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';
import { CpqPricingEngine } from '../cpq/pricing-engine.js';
import { checkDiscountApproval } from '../lib/discount-approval.js';
import { createDiscountRequestsService } from '../services/discount-requests.service.js';
import { createInvoicesService } from '../services/invoices.service.js';
import { createQuotesService } from '../services/quotes.service.js';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';

/**
 * Internal revenue API — the surface a scoped external token reaches through
 * integration-service.
 *
 * Why a separate surface instead of letting the external API call the user
 * routes: the user routes authorise a *person* by JWT and permission. An external
 * system is a different principal. This surface trusts `x-service-token` (the
 * same header the other internal routes already use) and takes the tenant from
 * `x-tenant-id`, which integration-service sets from the API token's own tenant
 * binding — a token cannot choose its tenant.
 *
 * Outbound actions require a decision matched against approval-service.
 */

function serviceTokenOk(request: FastifyRequest): boolean {
  return verifyInternalServiceToken(request.headers['x-service-token']);
}

function tenantFromHeaders(request: FastifyRequest): string {
  const raw = request.headers['x-tenant-id'];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ValidationError('x-tenant-id header is required');
  }
  return raw.trim();
}

/** Actor recorded on everything this surface writes: a token, not a person. */
function serviceActorContext(
  request: FastifyRequest,
  tenantId: string
): EngineContext {
  const tokenId = String(request.headers['x-api-token-id'] ?? 'unknown');
  return {
    audit: {
      actor: {
        userId: 'api-token:' + tokenId,
        tenantId,
        email: 'api-token@nexus.internal',
        roles: ['INTEGRATION'],
        permissions: [],
      },
      requestId: request.id,
      correlationId: String(request.headers['x-correlation-id'] ?? request.id),
      source: 'api',
    },
    now: new Date(),
  };
}

const IdParams = z.object({ id: z.string().min(1) });

export async function registerInternalRevenueRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma,
  producer: NexusProducer
): Promise<void> {
  const quotes = createQuotesService(prisma, producer);
  const invoices = createInvoicesService(prisma, producer);
  const commercial = createCommercialRecordsUseCase({
    prisma,
    producer,
    quotes,
    discountRequests: createDiscountRequestsService(prisma, producer),
    pricingEngine: new CpqPricingEngine(prisma),
    checkDiscountApproval,
  });

  await app.register(async (r) => {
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
        const tenantId = tenantFromHeaders(request);
        if (tenantId) enterTenantScope({ tenantId });
      });

    r.addHook('preHandler', async (request, reply) => {
      if (!serviceTokenOk(request)) {
        return reply.code(401).send({
          success: false,
          error: { code: 'UNAUTHORIZED', message: 'Invalid service token', requestId: request.id },
        });
      }
      return undefined;
    });

    // ── Quotes ───────────────────────────────────────────────────────────────
    function outbound(request: FastifyRequest) {
      const tenantId = tenantFromHeaders(request);
      const token = request.headers['x-api-token-id'];
      const key = request.headers['idempotency-key'];
      if (typeof token !== 'string' || !token.trim() || typeof key !== 'string' || !key.trim()) {
        throw new ValidationError('API token ID and idempotency key required');
      }
      return { id: IdParams.parse(request.params).id, ctx: serviceActorContext(request, tenantId) };
    }

    r.post('/internal/revenue/quotes/:id/send', async request => {
      const { ctx, id } = outbound(request);
      return { success: true, data: await publicSend(prisma, commercial, ctx, id, request.body) };
    });

    r.post('/internal/revenue/invoices/:id/capture', async request => {
      const { ctx, id } = outbound(request);
      return { success: true, data: await publicCapture(prisma, invoices, ctx, id, request.body) };
    });

    r.post('/internal/revenue/erp/aging', async (request, reply) => {
      const parsed = agingSnapshot.safeParse(request.body);
      if (!parsed.success) throw new ValidationError('Invalid AR snapshot');
      const state = await creditProfiles(prisma).ingestAging(tenantFromHeaders(request), parsed.data);
      if (state === 'CURRENCY_MISMATCH') return reply.code(409).send({ success: false, error: { code: state } });
      return reply.send({ success: true, data: { state } });
    });

    r.get('/internal/revenue/quotes', async (request, reply) => {
      const tenantId = tenantFromHeaders(request);
      const parsed = QuoteListQuerySchema.safeParse(request.query);
      if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
      const { page, limit, sortBy: _sortBy, sortDir, ...filters } = parsed.data;
      const result = await quotes.listQuotes(tenantId, filters, {
        page: page ?? 1,
        limit: limit ?? 20,
        sortDir: sortDir ?? 'desc',
      });
      return reply.send({ success: true, data: result });
    });

    r.get('/internal/revenue/quotes/:id', async (request, reply) => {
      const tenantId = tenantFromHeaders(request);
      const params = IdParams.safeParse(request.params);
      if (!params.success) throw new ValidationError('Invalid params', params.error.flatten());
      const quote = await quotes.getQuoteById(tenantId, params.data.id);
      return reply.send({ success: true, data: quote });
    });

    r.post('/internal/revenue/quotes', async (request, reply) => {
      const tenantId = tenantFromHeaders(request);
      const parsed = CreateQuoteSchema.safeParse(request.body);
      if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
      // Same code path as the user-facing route: one pricing engine, one set of
      // approval thresholds, one set of events. A draft created here is priced
      // exactly like a draft a rep creates.
      const quote = await commercial.createQuote(
        serviceActorContext(request, tenantId),
        parsed.data
      );
      return reply.code(201).send({ success: true, data: quote });
    });

    // ── Invoices ─────────────────────────────────────────────────────────────
    r.get('/internal/revenue/invoices', async (request, reply) => {
      const tenantId = tenantFromHeaders(request);
      const pagination = PaginationSchema.safeParse(request.query);
      if (!pagination.success) {
        throw new ValidationError('Invalid query', pagination.error.flatten());
      }
      const result = await invoices.listInvoices(tenantId, {}, {
        page: pagination.data.page ?? 1,
        limit: pagination.data.limit ?? 20,
        sortDir: 'desc',
      });
      return reply.send({ success: true, data: result });
    });

    /**
     * One contract, for a caller with no user session (the public portal's data page).
     *
     * id AND tenantId in the same predicate, deletedAt null, and a miss is a 404 whether
     * the id belongs to another tenant or to nothing at all. No list, no default tenant.
     */
    r.get('/internal/revenue/contracts/:id', async (request, reply) => {
      const tenantId = tenantFromHeaders(request);
      if (!tenantId) {
        return reply.code(400).send({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'x-tenant-id header is required', requestId: request.id },
        });
      }
      const params = IdParams.safeParse(request.params);
      if (!params.success) throw new ValidationError('Invalid params', params.error.flatten());
      const contract = await prisma.contract.findFirst({
        where: { id: params.data.id, tenantId, deletedAt: null },
      });
      if (!contract) {
        return reply.code(404).send({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Contract not found', requestId: request.id },
        });
      }
      return reply.send({ success: true, data: contract });
    });

    r.get('/internal/revenue/invoices/:id', async (request, reply) => {
      const tenantId = tenantFromHeaders(request);
      const params = IdParams.safeParse(request.params);
      if (!params.success) throw new ValidationError('Invalid params', params.error.flatten());
      const invoice = await invoices.getInvoiceById(tenantId, params.data.id);
      return reply.send({ success: true, data: invoice });
    });

    r.post('/internal/revenue/invoices', async (request, reply) => {
      const tenantId = tenantFromHeaders(request);
      const parsed = CreateInvoiceSchema.safeParse(request.body);
      if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
      // Creation always starts as a draft.
      const invoice = await invoices.createInvoice(tenantId, parsed.data);
      return reply.code(201).send({ success: true, data: invoice });
    });

    // ── Products (price list for the external system) ────────────────────────
    r.get('/internal/revenue/products', async (request, reply) => {
      const tenantId = tenantFromHeaders(request);
      const pagination = PaginationSchema.safeParse(request.query);
      if (!pagination.success) {
        throw new ValidationError('Invalid query', pagination.error.flatten());
      }
      const limit = Math.min(pagination.data.limit ?? 50, 200);
      // ?search= is what the chatbot's product search needs. Without it this route
      // returned the first page of every product, so a caller searching for one
      // name matched nothing and rendered that as "no products found" - a call
      // that succeeds and reads as an empty result instead of an error.
      const rawSearch = (request.query as { search?: unknown } | undefined)?.search;
      const search = typeof rawSearch === 'string' ? rawSearch.trim() : '';
      const rows = await prisma.product.findMany({
        where: {
          tenantId,
          isActive: true,
          ...(search
            ? {
                OR: [
                  { name: { contains: search, mode: 'insensitive' as const } },
                  { sku: { contains: search, mode: 'insensitive' as const } },
                ],
              }
            : {}),
        },
        orderBy: { sku: 'asc' },
        take: limit,
        select: {
          id: true,
          sku: true,
          name: true,
          currency: true,
          listPrice: true,
          taxable: true,
          taxCode: true,
          isActive: true,
        },
      });
      return reply.send({ success: true, data: rows });
    });
  }, { prefix: '/api/v1' });
}
