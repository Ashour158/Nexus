import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { NotFoundError, ValidationError } from '@nexus/service-utils';
import { apiPrincipal, requireApiToken, type ApiAuthOptions } from '../api-tokens/plugin.js';
import { publishedPolicy } from '../api-versioning.js';
import { createIdempotencyStore, idempotencyKeyFrom, type IdempotencyStore } from '../lib/idempotency.js';
import type { FinanceGateway } from '../services/finance-gateway.js';
import type { createWebhooksService } from '../services/webhooks.service.js';

import { registerPublicV1 } from './public-v1.routes.js';
import type { publicObjectRequest } from '../services/public-objects.js';
import type { PublicRedis } from '../lib/public-write.js';

export interface PublicApiDeps {
  auth: ApiAuthOptions;
  redis?: PublicRedis;
  objects?: typeof publicObjectRequest;
  finance: FinanceGateway;
  webhooks: ReturnType<typeof createWebhooksService>;
  idempotency?: IdempotencyStore;
  now?: () => Date;
}

const CreateQuoteBody = z.object({
  dealId: z.string().min(1),
  accountId: z.string().min(1),
  ownerId: z.string().min(1),
  contactId: z.string().optional(),
  name: z.string().min(1).max(200),
  currency: z.string().length(3),
  validUntil: z.string().datetime().optional(),
  terms: z.string().max(10_000).optional(),
  notes: z.string().max(5000).optional(),
  paymentTerms: z.string().max(50).optional(),
  appliedPromos: z.array(z.string().min(1).max(50)).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        quantity: z.number().int().min(1),
        competitiveOverridePrice: z.union([z.number(), z.string()]).optional(),
        manualOverridePrice: z.union([z.number(), z.string()]).optional(),
      })
    )
    .min(1),
});

const CreateInvoiceBody = z.object({
  accountId: z.string().min(1),
  currency: z.string().length(3),
  dueDate: z.string().datetime().optional(),
  notes: z.string().max(5000).optional(),
  lineItems: z
    .array(
      z.object({
        description: z.string().min(1).max(500),
        quantity: z.number().positive(),
        unitPrice: z.number().nonnegative(),
        discountPercent: z.number().min(0).max(100).default(0),
        taxPercent: z.number().min(0).max(100).default(0),
      })
    )
    .min(1),
});

const IdParam = z.object({ id: z.string().min(1) });

export async function registerPublicApiRoutes(app: FastifyInstance, deps: PublicApiDeps): Promise<void> {
  await registerPublicV1(app, deps, { quotes: CreateQuoteBody, invoices: CreateInvoiceBody });
  const idempotency = deps.idempotency ?? createIdempotencyStore();
  const now = deps.now ?? (() => new Date());

  await app.register(async (r) => {
    // ── Versions ─────────────────────────────────────────────────────────────
    // The same table the version hook enforces, published to callers, so an
    // integration can discover what it may pin and when a version retires.
    r.get('/ext/meta/versions', { preHandler: requireApiToken([], deps.auth) }, async (_request, reply) => {
      return reply.send({ success: true, data: publishedPolicy() });
    });

    // ── Identity ─────────────────────────────────────────────────────────────
    r.get(
      '/ext/whoami',
      { preHandler: requireApiToken([], deps.auth) },
      async (request, reply) => {
        const principal = apiPrincipal(request);
        return reply.send({
          success: true,
          data: {
            tokenId: principal.tokenId,
            name: principal.name,
            tenantId: principal.tenantId,
            scopes: principal.scopes,
            createdBy: principal.createdBy ?? null,
          },
        });
      }
    );

    // ── Quotes ───────────────────────────────────────────────────────────────
    r.get(
      '/ext/quotes',
      { preHandler: requireApiToken(['quotes:read'], deps.auth) },
      async (request, reply) => {
        const principal = apiPrincipal(request);
        const query = z
          .object({ limit: z.coerce.number().int().min(1).max(100).default(25), status: z.string().optional() })
          .safeParse(request.query);
        if (!query.success) throw new ValidationError('Invalid query', query.error.flatten());
        const data = await deps.finance.listQuotes(principal.tenantId, query.data);
        return reply.send({ success: true, data });
      }
    );

    r.get(
      '/ext/quotes/:id',
      { preHandler: requireApiToken(['quotes:read'], deps.auth) },
      async (request, reply) => {
        const principal = apiPrincipal(request);
        const params = IdParam.safeParse(request.params);
        if (!params.success) throw new ValidationError('Invalid params', params.error.flatten());
        const quote = await deps.finance.getQuote(principal.tenantId, params.data.id);
        if (!quote) throw new NotFoundError('Quote', params.data.id);
        return reply.send({ success: true, data: quote });
      }
    );

    r.post(
      '/ext/quotes',
      { preHandler: requireApiToken(['quotes:write'], deps.auth) },
      async (request, reply) => {
        const principal = apiPrincipal(request);
        const parsed = CreateQuoteBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());

        const key = idempotencyKeyFrom(request.headers);
        if (key) {
          const replay = idempotency.get(principal.tenantId + ':' + principal.tokenId, key, now().getTime());
          if (replay) return reply.code(replay.status).send(replay.body);
        }

        const quote = await deps.finance.createQuote(principal.tenantId, parsed.data, {
          idempotencyKey: key ?? request.id,
          tokenId: principal.tokenId,
        });
        const body = { success: true, data: quote };
        if (key) {
          idempotency.put(
            principal.tenantId + ':' + principal.tokenId,
            key,
            { status: 201, body },
            now().getTime()
          );
        }
        return reply.code(201).send(body);
      }
    );

    // ── Invoices ─────────────────────────────────────────────────────────────
    r.get(
      '/ext/invoices',
      { preHandler: requireApiToken(['invoices:read'], deps.auth) },
      async (request, reply) => {
        const principal = apiPrincipal(request);
        const query = z
          .object({ limit: z.coerce.number().int().min(1).max(100).default(25) })
          .safeParse(request.query);
        if (!query.success) throw new ValidationError('Invalid query', query.error.flatten());
        const data = await deps.finance.listInvoices(principal.tenantId, query.data);
        return reply.send({ success: true, data });
      }
    );

    r.get(
      '/ext/invoices/:id',
      { preHandler: requireApiToken(['invoices:read'], deps.auth) },
      async (request, reply) => {
        const principal = apiPrincipal(request);
        const params = IdParam.safeParse(request.params);
        if (!params.success) throw new ValidationError('Invalid params', params.error.flatten());
        const invoice = await deps.finance.getInvoice(principal.tenantId, params.data.id);
        if (!invoice) throw new NotFoundError('Invoice', params.data.id);
        return reply.send({ success: true, data: invoice });
      }
    );

    r.post(
      '/ext/invoices',
      { preHandler: requireApiToken(['invoices:write'], deps.auth) },
      async (request, reply) => {
        const principal = apiPrincipal(request);
        const parsed = CreateInvoiceBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());

        const key = idempotencyKeyFrom(request.headers);
        if (key) {
          const replay = idempotency.get(principal.tenantId + ':' + principal.tokenId, key, now().getTime());
          if (replay) return reply.code(replay.status).send(replay.body);
        }

        const invoice = await deps.finance.createInvoice(principal.tenantId, parsed.data, {
          idempotencyKey: key ?? request.id,
          tokenId: principal.tokenId,
        });
        const body = { success: true, data: invoice };
        if (key) {
          idempotency.put(
            principal.tenantId + ':' + principal.tokenId,
            key,
            { status: 201, body },
            now().getTime()
          );
        }
        return reply.code(201).send(body);
      }
    );

    // ── Price list ───────────────────────────────────────────────────────────
    r.get(
      '/ext/products',
      { preHandler: requireApiToken(['products:read'], deps.auth) },
      async (request, reply) => {
        const principal = apiPrincipal(request);
        const query = z
          .object({ limit: z.coerce.number().int().min(1).max(200).default(50) })
          .safeParse(request.query);
        if (!query.success) throw new ValidationError('Invalid query', query.error.flatten());
        const data = await deps.finance.listProducts(principal.tenantId, query.data);
        return reply.send({ success: true, data });
      }
    );

    // ── Webhook subscriptions owned by this token's tenant ───────────────────
    r.get(
      '/ext/webhooks',
      { preHandler: requireApiToken(['webhooks:read'], deps.auth) },
      async (_request, reply) => {
        const rows = await deps.webhooks.listSubscriptions();
        return reply.send({ success: true, data: rows });
      }
    );

    r.get(
      '/ext/webhooks/:id/deliveries',
      { preHandler: requireApiToken(['webhooks:read'], deps.auth) },
      async (request, reply) => {
        const params = IdParam.safeParse(request.params);
        if (!params.success) throw new ValidationError('Invalid params', params.error.flatten());
        const query = z
          .object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(25) })
          .safeParse(request.query);
        if (!query.success) throw new ValidationError('Invalid query', query.error.flatten());
        const result = await deps.webhooks.listDeliveries(params.data.id, query.data);
        return reply.send({ success: true, data: result });
      }
    );

    r.post(
      '/ext/webhooks/:id/deliveries/:deliveryId/replay',
      { preHandler: requireApiToken(['webhooks:write'], deps.auth) },
      async (request, reply) => {
        const params = z
          .object({ id: z.string().min(1), deliveryId: z.string().min(1) })
          .safeParse(request.params);
        if (!params.success) throw new ValidationError('Invalid params', params.error.flatten());
        const replayed = await deps.webhooks.replayDelivery(params.data.deliveryId, params.data.id);
        if (!replayed) throw new NotFoundError('WebhookDelivery', params.data.deliveryId);
        return reply.code(202).send({ success: true, data: { replayed: true } });
      }
    );
  });
}
