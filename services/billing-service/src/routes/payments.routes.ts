import { externalProvidersEnabled } from '../lib/external-providers.js';
import { billingCurrencies, computeInvoiceBalance, preciseAmount, toDecimal } from '../lib/billing-math.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { BusinessRuleError, PERMISSIONS, requirePermission, NotFoundError, ValidationError } from '@nexus/service-utils';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import type { BillingPrisma } from '../prisma.js';


const CreatePaymentSchema = z.object({
  invoiceId: z.string().cuid(),
  amount: z.number().positive().refine(preciseAmount),
  currency: z.enum(billingCurrencies).default('USD'),
  method: z.enum(['STRIPE', 'BANK_TRANSFER', 'CHEQUE', 'CASH', 'OTHER']).default('STRIPE'),
  status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'REFUNDED']).default('PENDING'),
  stripePaymentIntentId: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export async function registerPaymentsRoutes(
  app: FastifyInstance,
  prisma: BillingPrisma,
  _producer: NexusProducer
): Promise<void> {
  await app.register(
    async (r) => {
      // ─── LIST ────────────────────────────────────────────────────────────
      r.get(
        '/payments',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const payments = await prisma.payment.findMany({
            where: { tenantId: jwt.tenantId },
            orderBy: { createdAt: 'desc' },
          });
          return reply.send({ success: true, data: payments });
        }
      );

      // ─── CREATE / RECORD PAYMENT ──────────────────────────────────────────
      r.post(
        '/payments',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
        async (request, reply) => {
          const parsed = CreatePaymentSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;

          const { invoiceId, amount, currency, status, method, stripePaymentIntentId } = parsed.data;
          if ((method === 'STRIPE' || stripePaymentIntentId) && !externalProvidersEnabled()) {
            return reply.code(503).send({ success: false, error: 'Stripe is disabled' });
          }
          if (status === 'REFUNDED') throw new BusinessRuleError('Refunds require an existing payment.');
          const tenantId = jwt.tenantId;
          const payment = await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "tenantId"=${tenantId} AND id=${invoiceId} FOR UPDATE`;
            const invoice = await tx.invoice.findFirst({
              where: { id: invoiceId, tenantId, deletedAt: null }, include: { creditNotes: true, payments: true },
            });
            if (!invoice) throw new NotFoundError('Invoice not found');
            const outstanding = toDecimal(computeInvoiceBalance(invoice).outstanding);
            if (!['SENT', 'OPEN', 'PARTIAL', 'OVERDUE', 'PAST_DUE'].includes(invoice.status) ||
                invoice.currency !== currency || outstanding.lt(amount)) {
              throw new BusinessRuleError('Check the invoice status, currency and outstanding balance.');
            }
            const now = new Date();
            const receipt = await tx.payment.create({ data: {
              ...parsed.data, tenantId, metadata: parsed.data.metadata as never,
              completedAt: status === 'COMPLETED' ? now : undefined, failedAt: status === 'FAILED' ? now : undefined,
            } });
            if (status === 'COMPLETED') {
              if (outstanding.eq(amount)) await tx.invoice.update({
                where: { id: invoiceId, tenantId }, data: { status: 'PAID', paidAt: now },
              });
              await tx.outboxMessage.create({ data: {
                tenantId, topic: TOPICS.PAYMENTS, key: invoiceId, aggregateId: receipt.id, eventType: 'payment.received',
                headers: { eventType: 'payment.received', tenantId, source: 'billing-service' },
                payload: { tenantId, invoiceId, financeInvoiceId: invoice.financeInvoiceId,
                  amount, currency, method, paymentId: receipt.id },
              } });
            }
            return receipt;
          });
          return reply.code(201).send({ success: true, data: payment });
        }
      );
    },
    { prefix: '/api/v1/billing' }
  );
}
