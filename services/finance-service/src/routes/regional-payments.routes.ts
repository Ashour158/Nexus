import { checkBillingCurrency } from '../lib/settlement-engine.js';
import { externalProvidersEnabled, providerEnabled } from '../lib/external-providers.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import type { NexusProducer } from '@nexus/kafka';
import {
  PERMISSIONS,
  BusinessRuleError,
  NotFoundError,
  ValidationError,
  enterTenantScope,
  requirePermission,
} from '@nexus/service-utils';
import { IdParamSchema } from '@nexus/validation';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { balances } from '../services/withholding.service.js';
import { createInvoicesService } from '../services/invoices.service.js';
import {
  getRegionalPaymentGateway,
  type RegionalPaymentProvider,
} from '../lib/payment-gateways/index.js';

const CreatePaymentLinkSchema = z.object({
  provider: z.enum(['MOYASAR', 'TAP']).default('MOYASAR'),
  amount: z.number().positive().multipleOf(0.01).optional(),
  customerName: z.string().max(160).optional(),
  customerEmail: z.string().email().optional(),
  customerPhone: z.string().max(40).optional(),
  callbackUrl: z.string().url().optional(),
  successUrl: z.string().url().optional(),
  backUrl: z.string().url().optional(),
  expiresAt: z.string().datetime().optional(),
});

type StoredPaymentLink = {
  provider: RegionalPaymentProvider;
  externalId: string;
  paymentUrl: string;
  amount: number;
  amountMinor: number;
  currency: string;
  status: string;
  simulated: boolean;
  createdAt: string;
};

function readRawBody(request: FastifyRequest): string {
  const raw = (request as FastifyRequest & { rawBody?: string | Buffer }).rawBody;
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (typeof request.body === 'string') return request.body;
  return JSON.stringify(request.body ?? {});
}

/**
 * MENA Regional Payment Gateway Routes (v2.0 Day 4):
 * - `POST /api/v1/invoices/:id/payment-link`  (Moyasar / Tap hosted checkout link)
 * - `GET  /api/v1/invoices/:id/payment-links` (list generated payment links)
 * - `POST /api/v1/webhooks/moyasar`           (HMAC-SHA256 verified reconciliation)
 * - `POST /api/v1/webhooks/tap`               (Tap hashstring verified reconciliation)
 */
export async function registerRegionalPaymentsRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma,
  producer: NexusProducer
): Promise<void> {
  const invoices = createInvoicesService(prisma, producer);

  async function handleGatewayWebhook(
    provider: RegionalPaymentProvider,
    request: FastifyRequest,
    reply: FastifyReply
  ) {
    if (!providerEnabled(provider)) return reply.code(503).send({ success: false, error: 'Payment gateways are disabled' });
    const adapter = getRegionalPaymentGateway(provider);
    const rawBody = readRawBody(request);

    let verified;
    try {
      verified = adapter.verifyWebhook({
        rawBody,
        headers: request.headers as Record<string, string | string[] | undefined>,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      app.log.warn({ provider, err: message }, 'Regional payment webhook verification failed');
      return reply.code(401).send({
        success: false,
        error: { code: 'INVALID_WEBHOOK_SIGNATURE', message },
      });
    }

    if (verified.status !== 'PAID') {
      return reply.send({
        success: true,
        data: { reconciled: false, status: verified.status, eventId: verified.eventId },
      });
    }

    if (!verified.tenantId || !verified.invoiceId) {
      app.log.warn(
        { provider, eventId: verified.eventId },
        'Regional payment webhook missing tenantId or invoiceId metadata'
      );
      return reply.code(400).send({
        success: false,
        error: {
          code: 'MISSING_METADATA',
          message: 'Webhook metadata must include tenantId and invoiceId',
        },
      });
    }

    const tenantId = verified.tenantId;
    const invoiceId = verified.invoiceId;
    const gatewayRef = `${provider.toLowerCase()}:${verified.externalPaymentId}`;

    enterTenantScope({ tenantId });

    // Idempotency check: ignore redelivered webhooks for the same gatewayRef.
    const existing = await prisma.payment.findFirst({
      where: { tenantId, gatewayRef },
      select: { id: true, status: true, invoiceId: true, amount: true, currency: true },
    });
    if (existing) {
      if (existing.invoiceId !== invoiceId || existing.status !== 'COMPLETED' ||
          !new Decimal(existing.amount.toString()).eq(verified.amount) ||
          (verified.currency && existing.currency !== verified.currency)) {
        return reply.code(409).send({
          success: false,
          error: { code: 'PAYMENT_MISMATCH', message: 'Gateway receipt conflicts with the original payment' },
        });
      }
      return reply.send({
        success: true,
        data: {
          reconciled: false,
          duplicate: true,
          provider,
          eventId: verified.eventId,
          paymentId: existing.id,
        },
      });
    }

    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, tenantId },
      select: { id: true, status: true, currency: true },
    });
    if (!invoice) {
      return reply.code(404).send({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Invoice not found for webhook metadata' },
      });
    }
    if (invoice.status === 'PAID') {
      // A different provider receipt after settlement is an exception, not a retry.
      return reply.code(409).send({
        success: false,
        error: { code: 'PAYMENT_AFTER_SETTLEMENT', message: 'Invoice already settled. Reconcile this receipt separately.' },
      });
    }

    const payment = await invoices.recordPayment(tenantId, invoiceId, {
      amount: verified.amount,
      currency: verified.currency || invoice.currency,
      method: 'CREDIT_CARD',
      reference: verified.reference ?? verified.externalPaymentId,
      gateway: provider,
      gatewayRef,
      notes: `Reconciled via ${provider} webhook (${verified.paymentMethod ?? provider})`,
    });

    return reply.send({
      success: true,
      data: {
        reconciled: !payment.replayed,
        duplicate: Boolean(payment.replayed),
        provider,
        eventId: verified.eventId,
        paymentId: payment.id,
      },
    });
  }

  await app.register(
    async (r) => {
      r.post(
        '/invoices/:id/payment-link',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          if (!externalProvidersEnabled()) return reply.code(503).send({ success: false, error: 'Payment gateways are disabled' });
          const parsed = CreatePaymentLinkSchema.safeParse(request.body ?? {});
          if (!parsed.success) {
            throw new ValidationError('Invalid payment link request', parsed.error.flatten());
          }
          if (!providerEnabled(parsed.data.provider)) return reply.code(503).send({ success: false, error: 'Payment provider is disabled' });
          const jwt = request.user as JwtPayload;
          const tenantId = jwt.tenantId;

          const invoice = await prisma.invoice.findFirst({
            where: { id, tenantId },
          });
          if (!invoice) {
            throw new NotFoundError('Invoice', id);
          }
          if (!['SENT', 'OVERDUE', 'PARTIAL'].includes(invoice.status)) {
            throw new BusinessRuleError(
              `Cannot generate payment link for invoice in status ${invoice.status}`
            );
          }

          checkBillingCurrency(invoice.currency);
          const remaining = new Decimal(balances(invoice).outstandingAmount);
          if (remaining.lte(0)) {
            throw new BusinessRuleError('Invoice has no remaining balance due');
          }

          const requestedAmount = parsed.data.amount
            ? new Decimal(parsed.data.amount)
            : remaining;
          if (requestedAmount.dp() > 2 || !requestedAmount.gt(0)) {
            throw new BusinessRuleError('Enter a positive payment with at most two decimal places.');
          }
          if (requestedAmount.gt(remaining)) {
            throw new BusinessRuleError(
              `Requested payment link amount (${requestedAmount.toFixed(2)}) exceeds remaining balance (${remaining.toFixed(2)})`
            );
          }

          const adapter = getRegionalPaymentGateway(parsed.data.provider);
          const link = await adapter.createPaymentLink({
            tenantId,
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            amount: requestedAmount,
            currency: invoice.currency || 'SAR',
            description: `Invoice ${invoice.invoiceNumber}`,
            customerName: parsed.data.customerName,
            customerEmail: parsed.data.customerEmail,
            customerPhone: parsed.data.customerPhone,
            callbackUrl: parsed.data.callbackUrl,
            successUrl: parsed.data.successUrl,
            backUrl: parsed.data.backUrl,
            expiresAt: parsed.data.expiresAt,
          });

          const cf = ((invoice.customFields as Record<string, unknown> | null) ?? {});
          const existingLinks = Array.isArray(cf.paymentLinks)
            ? (cf.paymentLinks as StoredPaymentLink[])
            : [];
          const stored: StoredPaymentLink = {
            ...link,
            createdAt: new Date().toISOString(),
          };

          await prisma.invoice.update({
            where: { id: invoice.id },
            data: {
              customFields: {
                ...cf,
                latestPaymentUrl: link.paymentUrl,
                paymentLinks: [stored, ...existingLinks].slice(0, 20),
              } as unknown as Prisma.InputJsonValue,
            },
          });

          return reply.code(201).send({ success: true, data: stored });
        }
      );

      r.get(
        '/invoices/:id/payment-links',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const invoice = await prisma.invoice.findFirst({
            where: { id, tenantId: jwt.tenantId },
            select: { id: true, customFields: true },
          });
          if (!invoice) throw new NotFoundError('Invoice', id);
          const cf = (invoice.customFields as Record<string, unknown> | null) ?? {};
          const links = Array.isArray(cf.paymentLinks) ? cf.paymentLinks : [];
          return reply.send({ success: true, data: links });
        }
      );

      r.post('/webhooks/moyasar', async (request, reply) =>
        handleGatewayWebhook('MOYASAR', request, reply)
      );

      r.post('/webhooks/tap', async (request, reply) =>
        handleGatewayWebhook('TAP', request, reply)
      );
    },
    { prefix: '/api/v1' }
  );
}
