import { externalProvidersEnabled } from '../lib/external-providers.js';
import { billingCurrencies, computeInvoiceBalance, preciseAmount, toDecimal } from '../lib/billing-math.js';
import { lockInvoice, openInvoiceStatuses, reconcileDunning } from '../lib/settlement.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { BusinessRuleError, ConflictError, PERMISSIONS, requirePermission, NotFoundError, ValidationError } from '@nexus/service-utils';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import type { BillingPrisma } from '../prisma.js';

const ReceiptReference = z.string().trim().min(1).max(200).toUpperCase();
const RequestKey = z.string().trim().min(1).max(255).regex(/^[^,\s]+$/);

const CreatePaymentSchema = z.object({
  invoiceId: z.string().cuid(),
  amount: z.number().positive().refine(preciseAmount),
  currency: z.enum(billingCurrencies).default('USD'),
  method: z.enum(['STRIPE', 'BANK_TRANSFER', 'CHEQUE', 'CASH', 'OTHER']).default('STRIPE'),
  status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'REFUNDED']).default('PENDING'),
  reference: ReceiptReference.optional(),
  stripePaymentIntentId: z.string().trim().min(1).max(255).optional(),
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
          if ((method === 'STRIPE') !== !!stripePaymentIntentId) {
            throw new ValidationError('A Stripe payment requires a Stripe intent. Other methods cannot supply one.');
          }
          const legacyReference = ReceiptReference.optional().parse(parsed.data.metadata.reference);
          const legacyKey = RequestKey.optional().parse(parsed.data.metadata.idempotencyKey);
          const headerKey = RequestKey.optional().parse(request.headers['idempotency-key']);
          if ((legacyReference && parsed.data.reference && legacyReference !== parsed.data.reference) ||
              (legacyKey && headerKey && legacyKey !== headerKey)) {
            throw new ValidationError('Conflicting payment identities.');
          }
          const reference = parsed.data.reference ?? legacyReference ?? null;
          const idempotencyKey = headerKey ?? legacyKey ?? null;
          if (!reference && !stripePaymentIntentId && !idempotencyKey) {
            throw new ValidationError('Provide a stable payment reference or Idempotency-Key.');
          }
          const tenantId = jwt.tenantId;
          const { payment, replayed } = await prisma.$transaction(async tx => {
            await lockInvoice(tx, tenantId, invoiceId);
            const invoice = await tx.invoice.findFirst({
              where: { id: invoiceId, tenantId, deletedAt: null }, include: { creditNotes: true, payments: true },
            });
            if (!invoice) throw new NotFoundError('Invoice not found');
            // Check identity before status/balance so a full settlement can
            // also be retried. Tenant-wide indexes guard cross-invoice races.
            const matches = invoice.payments.filter(p =>
              (reference && p.reference === reference) ||
              (idempotencyKey && p.idempotencyKey === idempotencyKey) ||
              (stripePaymentIntentId && p.stripePaymentIntentId === stripePaymentIntentId));
            const prior = matches[0];
            if (prior) {
              if (matches.length !== 1 || !toDecimal(prior.amount).eq(amount) || prior.currency !== currency ||
                  prior.method !== method || prior.status !== status || prior.reference !== reference ||
                  prior.stripePaymentIntentId !== (stripePaymentIntentId ?? null)) {
                throw new ConflictError('A different payment', 'receipt identity');
              }
              return { payment: prior, replayed: true };
            }
            if (invoice.payments.some(p => p.status === 'COMPLETED' && !p.reference &&
                !p.idempotencyKey && !p.stripePaymentIntentId)) {
              throw new BusinessRuleError('Reconcile unidentified historic receipts before recording another payment.');
            }
            const outstanding = toDecimal(computeInvoiceBalance(invoice).outstanding);
            if (!openInvoiceStatuses.includes(invoice.status) ||
                invoice.currency !== currency || outstanding.lt(amount)) {
              throw new BusinessRuleError('Check the invoice status, currency and outstanding balance.');
            }
            const now = new Date();
            const receipt = await tx.payment.create({ data: {
              ...parsed.data, tenantId, reference, idempotencyKey, metadata: parsed.data.metadata as never,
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
                  amount, currency, method, reference, paymentId: receipt.id },
              } });
              await reconcileDunning(tx, tenantId, invoice.subscriptionId, now);
            }
            return { payment: receipt, replayed: false };
          });
          return reply.code(replayed ? 200 : 201).send({ success: true, data: payment, replayed });
        }
      );
    },
    { prefix: '/api/v1/billing' }
  );
}
