import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Decimal } from 'decimal.js';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  requirePermission,
  requireEntitlement,
  NotFoundError,
  ValidationError,
  BusinessRuleError,
} from '@nexus/service-utils';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import type { BillingPrisma } from '../prisma.js';
import { billingCurrencies, computeInvoiceBalance, money, preciseAmount } from '../lib/billing-math.js';
import { lockInvoice, openInvoiceStatuses, reconcileDunning } from '../lib/settlement.js';
import type { EntitlementResolver } from '@nexus/service-utils';

const IdParamSchema = z.object({ id: z.string().cuid() });

const IssueCreditNoteSchema = z.object({
  amount: z.number().positive().refine(preciseAmount),
  legalEntityId: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1),
  currency: z.string().length(3).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

/**
 * Credit-note / refund routes (COM-06). A credit note is issued against an
 * invoice with a reason + amount; it reduces the invoice's outstanding balance
 * (never the invoice amount) and emits `credit_note.issued`.
 *
 * Issuance demonstrates the entitlement guard (feature `credit_notes`).
 */
export async function registerCreditNotesRoutes(
  app: FastifyInstance,
  prisma: BillingPrisma,
  _producer: NexusProducer,
  entitlementResolver: EntitlementResolver
): Promise<void> {
  await app.register(
    async (r) => {
      // ─── ISSUE CREDIT NOTE AGAINST AN INVOICE ────────────────────────────
      r.post(
        '/invoices/:id/credit-notes',
        {
          preHandler: [
            requirePermission(PERMISSIONS.BILLING.CREDIT),
            requireEntitlement('credit_notes', { resolve: entitlementResolver }),
          ],
        },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = IssueCreditNoteSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;

          const { creditNote, balance } = await prisma.$transaction(async tx => {
            await lockInvoice(tx, jwt.tenantId, id);
            const invoice = await tx.invoice.findFirst({
              where: { id, tenantId: jwt.tenantId, deletedAt: null },
              include: { payments: true, creditNotes: true },
            });
            if (!invoice) throw new NotFoundError('Invoice not found');
            if (!openInvoiceStatuses.includes(invoice.status)) {
              throw new BusinessRuleError('Credit notes require an open invoice.');
            }
            if (!(billingCurrencies as readonly string[]).includes(invoice.currency) ||
                (parsed.data.currency && parsed.data.currency !== invoice.currency)) {
              throw new BusinessRuleError('Use the supported invoice currency for credits.');
            }
            if (invoice.creditNotes.some(note => note.status === 'ISSUED' &&
                (note.currency !== invoice.currency ||
                 (note.metadata as { legalEntityId?: string } | null)?.legalEntityId !== parsed.data.legalEntityId))) {
              throw new BusinessRuleError('Reconcile the existing credit issuer and currency first.');
            }
            const creditable = new Decimal(computeInvoiceBalance(invoice).outstanding);
            const requested = money(parsed.data.amount);
            if (requested.greaterThan(creditable)) {
              throw new BusinessRuleError(
                `Credit amount ${requested.toFixed(2)} exceeds creditable balance ${money(creditable).toFixed(2)}`
              );
            }

            // Serialize the existing per-tenant counter across distinct invoices.
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${jwt.tenantId}), hashtext('billing-credit'))::text`;
            const count = await tx.creditNote.count({ where: { tenantId: jwt.tenantId } });
            const number = `CN-${new Date().getFullYear()}-${String(count + 1).padStart(6, '0')}`;

            const creditNote = await tx.creditNote.create({
              data: {
                tenantId: jwt.tenantId,
                invoiceId: invoice.id,
                customerId: invoice.customerId,
                number,
                amount: requested.toFixed(2),
                currency: invoice.currency,
                reason: parsed.data.reason,
                // The tightened client type surfaced this: a Zod record is not Prisma's
                // InputJsonValue. The value is JSON the caller sent and is stored as-is.
                metadata: { ...parsed.data.metadata, legalEntityId: parsed.data.legalEntityId } as never,
              },
            });

            // Recompute balance including the new credit; if fully covered, mark PAID.
            const balance = computeInvoiceBalance({
              amount: invoice.amount,
              payments: invoice.payments,
              creditNotes: [...invoice.creditNotes, creditNote],
            });
            if (new Decimal(balance.outstanding).lessThanOrEqualTo(0) && invoice.status !== 'PAID') {
              await tx.invoice.update({
                where: { id: invoice.id, tenantId: jwt.tenantId },
                data: { status: 'PAID', paidAt: invoice.paidAt ?? new Date() },
              });
            }

            const tenantId = jwt.tenantId;
            await reconcileDunning(tx, tenantId, invoice.subscriptionId, new Date());
            const eventType = 'credit_note.issued';
            await tx.outboxMessage.create({ data: {
              tenantId, topic: TOPICS.INVOICES, key: invoice.id, aggregateId: creditNote.id, eventType: 'credit_note.issued',
              headers: { eventType, tenantId, source: 'billing-service' },
              payload: {
                tenantId, legalEntityId: parsed.data.legalEntityId, creditNoteId: creditNote.id,
                number: creditNote.number, invoiceId: invoice.id, invoiceNumber: invoice.number,
                financeInvoiceId: invoice.financeInvoiceId, customerId: invoice.customerId,
                amount: creditNote.amount.toString(), currency: creditNote.currency,
                reason: creditNote.reason, outstanding: balance.outstanding,
                issuedAt: creditNote.createdAt.toISOString(),
              },
            } });
            return { creditNote, balance };
          });

          return reply.code(201).send({ success: true, data: { creditNote, balance } });
        }
      );

      // ─── LIST CREDIT NOTES FOR AN INVOICE ────────────────────────────────
      r.get(
        '/invoices/:id/credit-notes',
        { preHandler: requirePermission(PERMISSIONS.BILLING.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const invoice = await prisma.invoice.findFirst({
            where: { id, tenantId: jwt.tenantId, deletedAt: null },
          });
          if (!invoice) throw new NotFoundError('Invoice not found');
          const creditNotes = await prisma.creditNote.findMany({
            where: { tenantId: jwt.tenantId, invoiceId: id },
            orderBy: { createdAt: 'desc' },
          });
          return reply.send({ success: true, data: creditNotes });
        }
      );
    },
    { prefix: '/api/v1/billing' }
  );
}
