import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NexusError, ValidationError, currentInternalServiceToken, runInTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
import { htmlToPdf } from '../services/pdf.service.js';
import { renderQuoteHtml } from '../services/templates/quote.template.js';
import { quoteToTemplateData } from './documents.routes.js';

/**
 * Internal (docker-network-only) HTML→PDF conversion.
 *
 * Rendering a PDF needs a headless Chromium, and this service already ships one.
 * Exposing it here lets other services (e.g. reporting-service's report export)
 * produce real PDFs without baking a second ~300MB browser into their images —
 * one Chromium in the estate rather than one per caller.
 *
 * The shared `createService` bootstrap skips its global JWT preHandler for
 * `/api/v1/internal/*` requests carrying a valid `x-service-token`, so the check
 * below is the authoritative gate.
 */

const QuotePdfParams = z.object({ quoteId: z.string().min(1) });

function tenantFromHeaders(req: FastifyRequest): string {
  const raw = req.headers['x-tenant-id'];
  return typeof raw === 'string' ? raw.trim() : '';
}

const HtmlToPdfSchema = z.object({
  // Generous but bounded: a large report still fits well under this, while an
  // unbounded body would let one request pin a browser process indefinitely.
  html: z.string().min(1).max(5_000_000),
  landscape: z.boolean().optional(),
});

/** Strict gate — fail closed when unconfigured. */
function verifyServiceToken(req: FastifyRequest): boolean {
  return verifyInternalServiceToken(req.headers['x-service-token']);
}

export async function registerInternalDocumentRoutes(app: FastifyInstance): Promise<void> {
  await app.register(
    async (r) => {
      // Render the same customer-safe snapshot validated by the portal. Do
      // not forward user HTML, internal notes, or arbitrary image URLs.
      r.post('/internal/documents/portal-quote', async (request, reply) => {
        if (!verifyServiceToken(request)) throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        const amount = z.union([z.number().finite(), z.string().regex(/^-?\d+(?:\.\d+)?$/)]).transform(String);
        const parsed = z.object({
          quoteNumber: z.string().min(1), name: z.string(), companyName: z.string().nullish(),
          validUntil: z.string().nullish(), terms: z.string().nullish(), currency: z.string().regex(/^[A-Z]{3}$/),
          total: amount, subtotal: amount, taxAmount: amount, discountAmount: amount,
          lineItems: z.array(z.object({
            productName: z.string().nullish(), name: z.string().nullish(), description: z.string().nullish(),
            quantity: amount, unitPrice: amount, discountPercent: amount.nullish(), total: amount,
          })).min(1),
        }).safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid quote', parsed.error.flatten());
        const q = parsed.data;
        const html = renderQuoteHtml({
          ...q, validUntil: q.validUntil?.slice(0, 10), terms: q.terms ?? undefined,
          companyName: q.companyName ?? undefined,
          lineItems: q.lineItems.map(line => ({
            name: line.productName ?? line.name ?? 'Item', description: line.description ?? undefined,
            qty: Number(line.quantity), unitPrice: line.unitPrice,
            discount: (line.discountPercent ?? '0') + '%', total: line.total,
          })),
        });
        return reply.header('Content-Type', 'application/pdf').send(await htmlToPdf(html));
      });

      r.post('/internal/documents/html-to-pdf', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        }
        const parsed = HtmlToPdfSchema.safeParse(request.body ?? {});
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());

        // NOTE: callers must pass SELF-CONTAINED html. Chromium will fetch any
        // remote resource the markup references, from inside the private network
        // — so a document with external references would turn this into an SSRF
        // primitive. Every current caller renders its own escaped template with
        // no external refs.
        let pdf: Buffer;
        try {
          pdf = await htmlToPdf(parsed.data.html);
        } catch (err) {
          throw new NexusError('PDF_RENDER_FAILED', (err as Error)?.message ?? 'render failed', 502);
        }
        reply.header('Content-Type', 'application/pdf');
        return reply.send(pdf);
      });

      /**
       * Quote PDF for a caller with no user session — the public portal's download.
       *
       * Same renderer and template as the user route, but the quote is read through
       * finance's internal revenue surface with this service's own mesh token and the
       * caller's tenant header. The user route forwards a person's JWT to finance, which
       * a portal has none of; posting a mesh token there got a 401 and surfaced to the
       * customer as a broken download.
       */
      r.get('/internal/documents/quotes/:quoteId/pdf', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          return reply.code(401).send({
            success: false,
            error: { code: 'UNAUTHORIZED', message: 'Invalid service token', requestId: request.id },
          });
        }
        const tenantId = tenantFromHeaders(request);
        if (!tenantId) {
          return reply.code(400).send({
            success: false,
            error: { code: 'VALIDATION_ERROR', message: 'x-tenant-id header is required', requestId: request.id },
          });
        }
        const params = QuotePdfParams.safeParse(request.params);
        if (!params.success) throw new ValidationError('Invalid params', params.error.flatten());
        // Bind the tenant this route resolved before any work runs, so the service's
        // own tenant-bound client is in scope for the duration of the handler.
        return runInTenantScope({ tenantId }, async () => {
        const financeBase = process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3002';
        const res = await fetch(
          `${financeBase}/api/v1/internal/quotes/${encodeURIComponent(params.data.quoteId)}`,
          {
            headers: {
              'x-service-token': currentInternalServiceToken(),
              'x-tenant-id': tenantId,
            },
          }
        );
        if (!res.ok) {
          request.log.error(
            { quoteId: params.data.quoteId, status: res.status },
            'quote PDF: finance refused the quote read'
          );
          return reply.code(502).send({
            success: false,
            error: {
              code: 'QUOTE_READ_FAILED',
              message: `Could not read the quote from finance (status ${res.status})`,
              requestId: request.id,
            },
          });
        }
        const body = (await res.json()) as { data?: Record<string, unknown> };
        const q = body.data;
        if (!q || !['SENT', 'VIEWED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CONVERTED'].includes(String(q.status)) ||
            !/^[A-Z]{3}$/.test(String(q.currency)) || q.total == null || q.subtotal == null ||
            !Array.isArray(q.lineItems) || !q.lineItems.length) {
          return reply.code(409).send({ success: false, error: { code: 'QUOTE_UNAVAILABLE', message: 'Quote unavailable' } });
        }
        const pdf = await htmlToPdf(renderQuoteHtml(quoteToTemplateData({ ...q, notes: undefined })));
        return reply.header('content-type', 'application/pdf').send(pdf);
        });
      });
    },
    { prefix: '/api/v1' }
  );
}
