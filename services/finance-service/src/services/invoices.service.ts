import { Decimal } from 'decimal.js';
import type { PaginatedResult } from '@nexus/shared-types';
import {
  BusinessRuleError,
  ConflictError,
  NotFoundError,
} from '@nexus/service-utils';
import type {
  CreateInvoiceInput,
  InvoiceLineItemInput,
  InvoiceListQuery,
  RecordPaymentInput,
  UpdateInvoiceInput,
} from '@nexus/validation';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import { OutboxWriter } from '@nexus/outbox';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type {
  Invoice,
  Payment,
} from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { toPaginatedResult } from '@nexus/shared-types';
import { allocateDocumentNumber, type SqlRunner } from '../lib/document-sequence.js';
import { roundMoney } from '../lib/money.js';
import { assertStatusUpdate, assertTransition } from '../lib/revenue-state.js';

type InvoiceListFilters = Omit<
  InvoiceListQuery,
  'page' | 'limit' | 'sortBy' | 'sortDir' | 'cursor'
>;

interface ListPagination {
  page: number;
  limit: number;
  sortBy?: string;
  sortDir: 'asc' | 'desc';
}

interface InvoiceTotals {
  subtotal: Decimal;
  discountAmount: Decimal;
  taxAmount: Decimal;
  total: Decimal;
}

function computeTotals(items: InvoiceLineItemInput[]): InvoiceTotals {
  let subtotal = new Decimal(0);
  let discountTotal = new Decimal(0);
  let taxTotal = new Decimal(0);

  for (const item of items) {
    // Each line is rounded to the currency scale before it is summed, so the
    // printed lines and the printed totals agree to the cent. Previously the
    // unrounded fractions were summed and then truncated on write to
    // `Decimal(18,2)`, which is where a one-cent drift came from.
    const lineSubtotal = roundMoney(new Decimal(item.quantity).times(item.unitPrice));
    const lineDiscount = roundMoney(lineSubtotal.times(item.discountPercent).dividedBy(100));
    const afterDiscount = lineSubtotal.minus(lineDiscount);
    const lineTax = roundMoney(afterDiscount.times(item.taxPercent).dividedBy(100));

    subtotal = subtotal.plus(lineSubtotal);
    discountTotal = discountTotal.plus(lineDiscount);
    taxTotal = taxTotal.plus(lineTax);
  }

  const roundedSubtotal = roundMoney(subtotal);
  const roundedDiscount = roundMoney(discountTotal);
  const roundedTax = roundMoney(taxTotal);
  const total = roundMoney(roundedSubtotal.minus(roundedDiscount).plus(roundedTax));
  return {
    subtotal: roundedSubtotal,
    discountAmount: roundedDiscount,
    taxAmount: roundedTax,
    total,
  };
}

function toPrismaDecimal(d: Decimal): Prisma.Decimal {
  return new Prisma.Decimal(d.toFixed(2));
}

// BL-04: allocate invoice numbers via the atomic DocumentSequence counter
// (race-free, gapless) instead of the old `findFirst desc + slice + 1`, which
// let concurrent creates read the same last number and collide on the unique
// constraint. Accepts any SqlRunner so the caller can allocate inside the same
// transaction as the invoice insert.
export async function generateInvoiceNumber(
  client: SqlRunner,
  tenantId: string
): Promise<string> {
  const year = new Date().getFullYear();
  const seq = await allocateDocumentNumber(client, tenantId, 'invoice', String(year));
  return `INV-${year}-${String(seq).padStart(6, '0')}`;
}

function buildWhere(
  tenantId: string,
  filters: InvoiceListFilters
): Prisma.InvoiceWhereInput {
  const where: Prisma.InvoiceWhereInput = { tenantId };
  if (filters.accountId) where.accountId = filters.accountId;
  if (filters.status) where.status = filters.status;
  if (filters.fromDate || filters.toDate) {
    where.createdAt = {
      ...(filters.fromDate ? { gte: new Date(filters.fromDate) } : {}),
      ...(filters.toDate ? { lte: new Date(filters.toDate) } : {}),
    };
  }
  if (filters.search?.trim()) {
    where.invoiceNumber = { contains: filters.search.trim(), mode: 'insensitive' };
  }
  return where;
}

export function createInvoicesService(
  prisma: FinancePrisma,
  producer: NexusProducer
) {
  // The money event goes through the outbox, in the same transaction as the
  // status change that makes it true. @nexus/outbox-relay drains this service's
  // OutboxMessage table (services/outbox-relay/src/config.ts lists finance), so
  // writing the row here is what publishes it - at-least-once, and only if the
  // write commits.
  const outbox = new OutboxWriter(prisma as never);
  async function loadOrThrow(tenantId: string, id: string): Promise<Invoice> {
    const row = await prisma.invoice.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundError('Invoice', id);
    return row;
  }

  // Single-flight guard for order → invoice creation. The pre-existing
  // `findFirst` check is a check-then-create race: two requests for the same
  // order both see "no invoice yet" and both create one, so an order gets
  // invoiced twice and invoice.created fires twice — money duplicated. Within a
  // process, coalescing concurrent calls onto one in-flight promise makes the
  // create+publish happen exactly once. (A DB unique constraint is the
  // cross-replica backstop and is tracked separately; this closes the common,
  // same-instance case and is what the concurrency regression test asserts.)
  // Keyed per factory instance so tests and tenants never share state.
  const inflightInvoiceByOrder = new Map<string, Promise<Invoice>>();

  return {
    async listInvoices(
      tenantId: string,
      filters: InvoiceListFilters,
      pagination: ListPagination
    ): Promise<PaginatedResult<Invoice>> {
      const where = buildWhere(tenantId, filters);
      const [total, rows] = await Promise.all([
        prisma.invoice.count({ where }),
        prisma.invoice.findMany({
          where,
          skip: (pagination.page - 1) * pagination.limit,
          take: pagination.limit,
          orderBy: { createdAt: pagination.sortDir },
        }),
      ]);
      return toPaginatedResult(rows, total, pagination.page, pagination.limit);
    },

    async getInvoiceById(tenantId: string, id: string) {
      return prisma.invoice.findFirst({
        where: { id, tenantId },
        include: { payments: true },
      });
    },

    async createInvoice(
      tenantId: string,
      data: CreateInvoiceInput
    ): Promise<Invoice> {
      if (data.lineItems.length === 0) {
        throw new BusinessRuleError('Invoice must have at least one line item');
      }
      const totals = computeTotals(data.lineItems);

      // BL-04: allocate the invoice number and insert atomically so concurrent
      // creates never collide and a failed insert never burns a number.
      const created = await prisma.$transaction(async (tx) => {
        const invoiceNumber = await generateInvoiceNumber(tx, tenantId);
        return tx.invoice.create({
          data: {
            tenantId,
            accountId: data.accountId,
            subscriptionId: data.subscriptionId ?? null,
            contractId: data.contractId ?? null,
            invoiceNumber,
            status: 'DRAFT',
            currency: data.currency,
            subtotal: toPrismaDecimal(totals.subtotal),
            discountAmount: toPrismaDecimal(totals.discountAmount),
            taxAmount: toPrismaDecimal(totals.taxAmount),
            total: toPrismaDecimal(totals.total),
            dueDate: data.dueDate ? new Date(data.dueDate) : null,
            lineItems: data.lineItems as unknown as Prisma.InputJsonValue,
            notes: data.notes ?? null,
            customFields: data.customFields as Prisma.InputJsonValue,
          },
        });
      });

      await producer
        .publish(TOPICS.INVOICES, {
          type: 'invoice.created',
          tenantId,
          payload: {
            invoiceId: created.id,
            accountId: created.accountId,
            orderId: created.orderId ?? null,
            total: Number(created.total.toFixed(2)),
            dueDate: (created.dueDate ?? created.createdAt).toISOString(),
            // The billing invoice this AR document was issued for, when there is
            // one. billing-service writes it onto its own invoice so the money can
            // be attached to the document finance issued instead of matched by
            // number. Undefined for an invoice issued for anything other than a
            // billing period, which is every invoice this service creates today.
            billingInvoiceId: created.externalInvoiceId ?? undefined,
          },
        })
        .catch(() => undefined);

      return created;
    },

    /**
     * BL-02: create an invoice FROM a confirmed SalesOrder. The money is derived
     * server-side from the order (subtotal / tax / discount / total / currency /
     * line items are copied verbatim) — the client cannot supply totals here — and
     * `invoice.orderId` (plus the upstream `quoteId`, if any) is set so the
     * won-deal → order → invoice chain is linked end-to-end. Idempotent per order:
     * if a non-void invoice already exists for the order it is returned unchanged.
     */
    async createInvoiceFromOrder(
      tenantId: string,
      orderId: string,
      opts: { dueDate?: string; notes?: string } = {}
    ): Promise<Invoice> {
      // Coalesce concurrent calls for the SAME order onto one in-flight promise.
      // The get/set below must stay synchronous (no await between them) so a
      // second concurrent caller observes the first's entry before it can start
      // its own create.
      const key = `${tenantId}:${orderId}`;
      const inflight = inflightInvoiceByOrder.get(key);
      if (inflight) return inflight;

      const promise = (async (): Promise<Invoice> => {
        const order = await prisma.salesOrder.findFirst({
          where: { id: orderId, tenantId },
        });
        if (!order) throw new NotFoundError('SalesOrder', orderId);

        // Idempotency: don't re-invoice an order that already has a live invoice.
        const existing = await prisma.invoice.findFirst({
          where: { tenantId, orderId, status: { not: 'VOID' } },
        });
        if (existing) return existing;

        const created = await prisma.$transaction(async (tx) => {
          const invoiceNumber = await generateInvoiceNumber(tx, tenantId);
          return tx.invoice.create({
            data: {
              tenantId,
              accountId: order.accountId,
              orderId: order.id,
              quoteId: order.quoteId ?? null,
              invoiceNumber,
              status: 'DRAFT',
              // Server-derived money — copied from the order, never from the client.
              currency: order.currency,
              subtotal: order.subtotal,
              discountAmount: order.discountAmount,
              taxAmount: order.taxAmount,
              total: order.total,
              dueDate: opts.dueDate ? new Date(opts.dueDate) : null,
              lineItems: order.lineItems as Prisma.InputJsonValue,
              notes: opts.notes ?? null,
              customFields: {
                sourceOrderId: order.id,
                sourceOrderNumber: order.orderNumber,
                sourceQuoteId: order.quoteId ?? null,
              } as Prisma.InputJsonValue,
            },
          });
        });

        await producer
          .publish(TOPICS.INVOICES, {
            type: 'invoice.created',
            tenantId,
            payload: {
              invoiceId: created.id,
              accountId: created.accountId,
              orderId: created.orderId ?? null,
              quoteId: created.quoteId ?? null,
              total: Number(created.total.toFixed(2)),
              currency: created.currency,
              dueDate: (created.dueDate ?? created.createdAt).toISOString(),
              // See the note in createInvoice: the billing invoice this AR document
              // was issued for, undefined until finance issues for a billing period.
              billingInvoiceId: created.externalInvoiceId ?? undefined,
            },
          })
          .catch(() => undefined);

        return created;
      })();

      inflightInvoiceByOrder.set(key, promise);
      try {
        return await promise;
      } finally {
        // Clear as soon as this batch of concurrent callers settles, so a later
        // legitimate re-invoice (e.g. after a void) is not blocked by a stale
        // entry.
        inflightInvoiceByOrder.delete(key);
      }
    },

    async updateInvoice(
      tenantId: string,
      id: string,
      data: UpdateInvoiceInput
    ): Promise<Invoice> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status === 'PAID' && data.lineItems) {
        throw new BusinessRuleError('Cannot modify line items on a paid invoice');
      }

      // A status arriving on a generic update is still a lifecycle move: DRAFT →
      // PAID without a payment, PAID → DRAFT, un-voiding a void invoice. The
      // table in lib/revenue-state.ts owns the legal moves; this route may not
      // reach a human-only state (PAID) at all.
      if (data.status !== undefined && data.status !== existing.status) {
        assertStatusUpdate('invoice', existing.status, data.status);
        if (existing.status === 'VOID') {
          throw new BusinessRuleError('A voided invoice cannot be reopened');
        }
        if (data.status === 'PARTIAL') {
          throw new BusinessRuleError(
            'PARTIAL is derived from recorded payments, not set directly'
          );
        }
      }

      const update: Prisma.InvoiceUpdateInput = {};
      if (data.status !== undefined) update.status = data.status;
      if (data.dueDate !== undefined) {
        update.dueDate = data.dueDate ? new Date(data.dueDate) : null;
      }
      if (data.notes !== undefined) update.notes = data.notes;
      if (data.customFields !== undefined) {
        update.customFields = data.customFields as Prisma.InputJsonValue;
      }
      if (data.lineItems !== undefined) {
        const totals = computeTotals(data.lineItems);
        update.lineItems = data.lineItems as unknown as Prisma.InputJsonValue;
        update.subtotal = toPrismaDecimal(totals.subtotal);
        update.discountAmount = toPrismaDecimal(totals.discountAmount);
        update.taxAmount = toPrismaDecimal(totals.taxAmount);
        update.total = toPrismaDecimal(totals.total);
      }
      return prisma.invoice.update({ where: { id }, data: update });
    },

    async sendInvoice(tenantId: string, id: string): Promise<Invoice> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status !== 'DRAFT') {
        throw new BusinessRuleError('Only draft invoices can be sent');
      }
      assertTransition('invoice', existing.status, 'SENT');
      const updated = await prisma.invoice.update({
        where: { id },
        data: { status: 'SENT' },
      });
      await producer
        .publish(TOPICS.INVOICES, {
          type: 'invoice.sent',
          tenantId,
          payload: {
            invoiceId: updated.id,
            accountId: updated.accountId,
            total: Number(updated.total.toFixed(2)),
            sentAt: updated.updatedAt.toISOString(),
          },
        })
        .catch(() => undefined);
      return updated;
    },

    async markPaid(tenantId: string, id: string): Promise<Invoice> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status === 'VOID') {
        throw new BusinessRuleError('Cannot mark a voided invoice as paid');
      }
      if (existing.status === 'PAID') {
        throw new ConflictError('Invoice', 'already paid');
      }
      // PAID is human-only: reaching it means money arrived, so the lifecycle
      // table must agree before the row is written.
      assertTransition('invoice', existing.status, 'PAID', { allowHumanOnly: true });
      // The status change and the event that announces it commit together.
      // Before this, the update committed on its own and the publish followed
      // with `.catch(() => undefined)`: a failure there left the invoice PAID
      // with no invoice.paid anywhere, and the catch made it silent. Marking
      // paid is the operation a finance person repeats and retries, so it is
      // the one where "PAID but nobody heard" is hardest to notice by hand.
      return prisma.$transaction(async (tx) => {
        const updated = await tx.invoice.update({
          where: { id },
          data: { status: 'PAID', paidAt: new Date(), paidAmount: existing.total },
        });
        await outbox.schedule(tx as never, {
          topic: TOPICS.PAYMENTS,
          tenantId,
          aggregateId: updated.id,
          correlationId: `invoice.paid:${updated.id}`,
          headers: { eventType: 'invoice.paid', source: 'finance-service', tenantId },
          payload: {
            invoiceId: updated.id,
            accountId: updated.accountId,
            amount: Number(updated.total.toFixed(2)),
            markedPaid: true,
          },
        });
        return updated;
      });
    },

    async voidInvoice(tenantId: string, id: string): Promise<Invoice> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status === 'PAID') {
        throw new BusinessRuleError('Cannot void a paid invoice');
      }
      assertTransition('invoice', existing.status, 'VOID');
      return prisma.invoice.update({ where: { id }, data: { status: 'VOID' } });
    },

    async recordPayment(
      tenantId: string,
      invoiceId: string,
      data: RecordPaymentInput
    ): Promise<Payment> {
      const invoice = await loadOrThrow(tenantId, invoiceId);
      if (invoice.status === 'VOID') {
        throw new BusinessRuleError('Cannot record payment on a voided invoice');
      }
      if (invoice.status === 'PAID') {
        throw new ConflictError('Invoice', 'paid');
      }
      // COM-02 (root cause): a payment in a different currency than the invoice
      // cannot be summed against the invoice total (no FX rate is threaded into
      // this path). Previously such payments were accepted, then silently
      // EXCLUDED from the paid-total below — leaving the invoice OPEN and
      // dunning a customer who had actually paid. Reject at the source instead
      // of accepting money we cannot reconcile.
      if (data.currency !== invoice.currency) {
        throw new BusinessRuleError(
          `Payment currency ${data.currency} does not match invoice currency ${invoice.currency}. ` +
            `Convert the payment before recording it, or issue the invoice in ${data.currency}.`
        );
      }

      const { payment } = await prisma.$transaction(async (tx) => {
        if (data.gateway === 'PUBLIC_API') {
          await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "tenantId"=${tenantId} AND id=${invoiceId} FOR UPDATE`;
          const current = await tx.invoice.findFirstOrThrow({ where: { tenantId, id: invoiceId } });
          const due = new Decimal(current.total.toString()).minus(current.paidAmount?.toString() ?? 0);
          if (!['SENT', 'OVERDUE', 'PARTIAL'].includes(current.status) || current.currency !== data.currency ||
              due.lt(data.amount)) throw new BusinessRuleError('Capture exceeds the outstanding invoice balance');
        }
        // Idempotency: a retried request carrying the same external payment
        // reference must not record a SECOND payment (transport retries, a
        // double-clicked "mark paid"). If a prior COMPLETED payment already
        // carries this reference, re-derive the invoice status from the existing
        // set and return WITHOUT inserting a duplicate row or re-publishing. A
        // DB unique on (tenantId, reference) is the cross-replica backstop and
        // is tracked separately; this closes the retry case the regression test
        // asserts.
        if (data.reference) {
          const priors = await tx.payment.findMany({
            where: { invoiceId, tenantId, status: 'COMPLETED' },
          });
          const dup = priors.find((pmt) => pmt.reference === data.reference);
          if (dup) {
            const paidSoFar = priors
              .filter((pmt) => pmt.currency === invoice.currency)
              .reduce(
                (acc, cur) => acc.plus(new Decimal(cur.amount.toString())),
                new Decimal(0)
              );
            const invTotal = new Decimal(invoice.total.toString());
            let status: Prisma.InvoiceUpdateInput['status'];
            if (paidSoFar.greaterThanOrEqualTo(invTotal)) status = 'PAID';
            else if (paidSoFar.greaterThan(0)) status = 'PARTIAL';
            else status = invoice.status;
            const u = await tx.invoice.update({
              where: { id: invoiceId },
              data: {
                status,
                paidAmount: new Prisma.Decimal(paidSoFar.toFixed(2)),
                paidAt: status === 'PAID' ? invoice.paidAt ?? new Date() : invoice.paidAt,
              },
            });
            return { payment: dup, updated: u, isNew: false };
          }
        }

        const p = await tx.payment.create({
          data: {
            tenantId,
            invoiceId,
            amount: new Prisma.Decimal(data.amount),
            currency: data.currency,
            method: data.method,
            status: 'COMPLETED',
            reference: data.reference ?? null,
            gateway: data.gateway ?? null,
            gatewayRef: data.gatewayRef ?? null,
            paidAt: data.paidAt ? new Date(data.paidAt) : new Date(),
            notes: data.notes ?? null,
          },
        });

        const allPayments = await tx.payment.findMany({
          where: { invoiceId, tenantId, status: 'COMPLETED' },
        });
        // COM-02: payments made in a currency other than the invoice's must NOT
        // be summed 1:1 against the invoice total — doing so mis-computes the
        // paid / partial / paid state. No FX rate is threaded into this path, so
        // only same-currency payments count toward the paid total; any
        // mismatched-currency payments are excluded and flagged for follow-up.
        const invoiceCurrency = invoice.currency;
        const mismatchedPayments = allPayments.filter(
          (pmt) => pmt.currency !== invoiceCurrency
        );
        if (mismatchedPayments.length > 0) {
          console.warn(
            '[invoices.service] Excluding foreign-currency payments from paid-total (no FX conversion available)',
            {
              invoiceId,
              invoiceCurrency,
              mismatched: mismatchedPayments.map((pmt) => ({
                id: pmt.id,
                currency: pmt.currency,
                amount: pmt.amount.toString(),
              })),
            }
          );
        }
        const totalPaid = allPayments
          .filter((pmt) => pmt.currency === invoiceCurrency)
          .reduce(
            (acc, cur) => acc.plus(new Decimal(cur.amount.toString())),
            new Decimal(0)
          );
        const invoiceTotal = new Decimal(invoice.total.toString());

        let newStatus: Prisma.InvoiceUpdateInput['status'];
        if (totalPaid.greaterThanOrEqualTo(invoiceTotal)) newStatus = 'PAID';
        else if (totalPaid.greaterThan(0)) newStatus = 'PARTIAL';
        else newStatus = invoice.status;

        const u = await tx.invoice.update({
          where: { id: invoiceId },
          data: {
            status: newStatus,
            paidAmount: new Prisma.Decimal(totalPaid.toFixed(2)),
            paidAt:
              newStatus === 'PAID'
                ? data.paidAt
                  ? new Date(data.paidAt)
                  : new Date()
                : invoice.paidAt,
          },
        });
        // Only on a genuinely new payment, and only after the update: a retried
        // reference returns earlier with isNew false and must add nothing. The
        // guard's position is the idempotency guarantee, not a style choice.
        if (u.status === 'PAID') {
          await outbox.schedule(tx as never, {
            topic: TOPICS.PAYMENTS,
            tenantId,
            aggregateId: u.id,
            correlationId: `invoice.paid:${u.id}`,
            headers: { eventType: 'invoice.paid', source: 'finance-service', tenantId },
            payload: {
              invoiceId: u.id,
              accountId: u.accountId,
              amount: Number(u.total.toFixed(2)),
            },
          });
        }

        return { payment: p, updated: u, isNew: true };
      });

      // invoice.paid is written inside the transaction above, not here. It used
      // to be published after the commit with `.catch(() => undefined)`: a
      // publish failure was silent, the invoice stayed PAID, and finance and
      // reporting never heard that money moved. The guard that stopped a retry
      // double-publishing moved inside with it, after the status update.
      return payment;
    },

    async listPayments(tenantId: string, invoiceId: string): Promise<Payment[]> {
      await loadOrThrow(tenantId, invoiceId);
      return prisma.payment.findMany({
        where: { invoiceId, tenantId },
        orderBy: { createdAt: 'desc' },
      });
    },
  };
}

export type InvoicesService = ReturnType<typeof createInvoicesService>;
