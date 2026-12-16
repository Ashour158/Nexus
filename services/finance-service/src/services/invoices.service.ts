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

interface CurrencyBalance {
  currency: string;
  outstanding: string;
  collected: string;
}

// Group before pagination so the KPIs and invoice count always share a filter.
// Fully paid legacy invoices may have a null paidAmount.
export function summarizeInvoices(groups: Array<{
  currency: string;
  status: string;
  _sum: { total: { toString(): string } | null; paidAmount: { toString(): string } | null };
}>): CurrencyBalance[] {
  const balances = new Map<string, CurrencyBalance>();
  for (const { currency, status, _sum } of groups) {
    const balance = balances.get(currency) ?? { currency, outstanding: '0.00', collected: '0.00' };
    const gross = new Decimal(_sum.total?.toString() ?? '0');
    const paid = status === 'PAID' && _sum.paidAmount === null ? gross : new Decimal(_sum.paidAmount?.toString() ?? '0');
    if (status !== 'DRAFT') {
      balance.collected = paid.plus(balance.collected).toFixed(2);
    }
    if (['SENT', 'OVERDUE', 'PARTIAL'].includes(status)) {
      balance.outstanding = gross.minus(paid).plus(balance.outstanding).toFixed(2);
    }
    balances.set(currency, balance);
  }
  return [...balances.values()].sort((a, b) => a.currency.localeCompare(b.currency));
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


  // All balance-changing commands take the same row lock before reading any
  // receipts. The lock spans the receipt, status and outbox writes together.
  function withInvoice<T>(tenantId: string, id: string,
    fn: (tx: Prisma.TransactionClient, invoice: Invoice) => Promise<T>): Promise<T> {
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const invoice = await tx.invoice.findFirst({ where: { tenantId, id } });
      if (!invoice) throw new NotFoundError('Invoice', id);
      return fn(tx, invoice);
    });
  }

  async function ensureVoidable(tx: Prisma.TransactionClient, invoice: Invoice) {
    if (invoice.status === 'PAID') throw new BusinessRuleError('Cannot void a paid invoice');
    assertTransition('invoice', invoice.status, 'VOID');
    if (invoice.status === 'PARTIAL' || Number(invoice.paidAmount) > 0 ||
        await tx.payment.count({ where: { tenantId: invoice.tenantId, invoiceId: invoice.id, status: 'COMPLETED' } })) {
      throw new BusinessRuleError('Cannot void an invoice with recorded payments. Reconcile the receipts first.');
    }
  }

  function applyReceipt(tenantId: string, invoiceId: string, input?: RecordPaymentInput, actor?: string) {
    return withInvoice(tenantId, invoiceId, async (tx, invoice) => {
      const receipts = await tx.payment.findMany({ where: { tenantId, invoiceId } });
      const reference = input?.reference?.trim() || null;
      const gatewayRef = input?.gatewayRef?.trim() || null;
      const duplicate = receipts.find(p => (reference && p.reference === reference) ||
        (gatewayRef && p.gatewayRef === gatewayRef));
      if (duplicate && input) {
        if (duplicate.status !== 'COMPLETED' || !new Decimal(duplicate.amount.toString()).eq(input.amount) ||
            duplicate.currency !== input.currency || duplicate.method !== input.method ||
            duplicate.reference !== reference || duplicate.gatewayRef !== gatewayRef ||
            duplicate.gateway !== (input.gateway ?? null)) {
          throw new ConflictError('Payment', 'reference already used with different details');
        }
        return { payment: { ...duplicate, replayed: true }, updated: invoice };
      }
      if (invoice.status === 'VOID') throw new BusinessRuleError('Cannot record payment on a voided invoice');
      if (invoice.status === 'PAID') throw new ConflictError('Invoice', 'already paid');
      assertTransition('invoice', invoice.status, 'PAID', { allowHumanOnly: true });
      if (input && input.currency !== invoice.currency) {
        throw new BusinessRuleError(`Payment currency ${input.currency} does not match invoice currency ${invoice.currency}.`);
      }
      const completed = receipts.filter(p => p.status === 'COMPLETED');
      const paid = completed.reduce((sum, p) => sum.plus(p.amount.toString()), new Decimal(0));
      if (completed.some(p => p.currency !== invoice.currency) ||
          !paid.eq(invoice.paidAmount?.toString() ?? 0) || (invoice.status === 'PARTIAL' && paid.isZero())) {
        throw new BusinessRuleError('Payment history does not match the invoice. Reconcile receipts before recording another payment.');
      }
      const remaining = new Decimal(invoice.total.toString()).minus(paid);
      const amount = input ? new Decimal(input.amount) : remaining;
      if (!amount.isFinite() || amount.lte(0) || amount.decimalPlaces() > 2) {
        throw new BusinessRuleError('Enter a positive payment with at most two decimal places.');
      }
      if (amount.gt(remaining)) throw new BusinessRuleError('Payment exceeds the outstanding balance.');
      const paidAt = input?.paidAt ? new Date(input.paidAt) : new Date();
      const payment = await tx.payment.create({
        data: {
          tenantId, invoiceId, amount: new Prisma.Decimal(amount.toFixed(2)), currency: invoice.currency,
          method: input?.method ?? 'OTHER', status: 'COMPLETED', reference,
          gateway: input?.gateway ?? null, gatewayRef, paidAt,
          notes: input ? input.notes ?? null : 'Marked paid manually' + (actor ? ' by ' + actor : ''),
        },
      });
      const settled = amount.eq(remaining);
      const updated = await tx.invoice.update({
        where: { id: invoiceId, tenantId },
        data: {
          status: settled ? 'PAID' : 'PARTIAL',
          paidAmount: new Prisma.Decimal(paid.plus(amount).toFixed(2)),
          paidAt: settled ? paidAt : null,
        },
      });
      if (settled) {
        await outbox.schedule(tx as never, {
          topic: TOPICS.PAYMENTS, tenantId, aggregateId: updated.id,
          correlationId: `invoice.paid:${updated.id}`,
          headers: { eventType: 'invoice.paid', source: 'finance-service', tenantId },
          payload: {
            invoiceId: updated.id, accountId: updated.accountId,
            amount: Number(updated.total.toFixed(2)), ...(!input && { markedPaid: true }),
          },
        });
      }
      return { payment, updated };
    });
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
    ): Promise<PaginatedResult<Invoice> & { balances: CurrencyBalance[] }> {
      const where = buildWhere(tenantId, filters);
      const [total, rows, groups, legacyPaid] = await Promise.all([
        prisma.invoice.count({ where }),
        prisma.invoice.findMany({
          where,
          skip: (pagination.page - 1) * pagination.limit,
          take: pagination.limit,
          orderBy: [{ createdAt: pagination.sortDir }, { id: pagination.sortDir }],
        }),
        prisma.invoice.groupBy({
          by: ['currency', 'status'],
          where: { ...where, NOT: { status: 'PAID', paidAmount: null } },
          _sum: { total: true, paidAmount: true },
        }),
        prisma.invoice.groupBy({
          by: ['currency', 'status'],
          where: { AND: [where, { status: 'PAID', paidAmount: null }] },
          _sum: { total: true, paidAmount: true },
        }),
      ]);
      return { ...toPaginatedResult(rows, total, pagination.page, pagination.limit), balances: summarizeInvoices([...groups, ...legacyPaid]) };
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
      return withInvoice(tenantId, id, async (tx, existing) => {
        if (existing.status !== 'DRAFT' && data.lineItems) {
          throw new BusinessRuleError('Only draft invoice lines can be modified');
        }

        // A status arriving on a generic update is still a lifecycle move: DRAFT →
        // PAID without a payment, PAID → DRAFT, un-voiding a void invoice. The
        // table in lib/revenue-state.ts owns the legal moves; this route may not
        // reach a human-only state (PAID) at all.
        if (data.status !== undefined && data.status !== existing.status) {
          assertStatusUpdate('invoice', existing.status, data.status);
          if (data.status === 'VOID') await ensureVoidable(tx, existing);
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
        return tx.invoice.update({ where: { id, tenantId }, data: update });
      });
    },

    async sendInvoice(tenantId: string, id: string): Promise<Invoice> {
      const updated = await withInvoice(tenantId, id, async (tx, existing) => {
        if (existing.status !== 'DRAFT') {
          throw new BusinessRuleError('Only draft invoices can be sent');
        }
        assertTransition('invoice', existing.status, 'SENT');
        return tx.invoice.update({
          where: { id },
          data: { status: 'SENT' },
        });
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

    async markPaid(tenantId: string, id: string, actor?: string): Promise<Invoice> {
      return (await applyReceipt(tenantId, id, undefined, actor)).updated;
    },

    async voidInvoice(tenantId: string, id: string): Promise<Invoice> {
      return withInvoice(tenantId, id, async (tx, invoice) => {
        await ensureVoidable(tx, invoice);
        return tx.invoice.update({ where: { id, tenantId }, data: { status: 'VOID' } });
      });
    },

    async recordPayment(tenantId: string, invoiceId: string, data: RecordPaymentInput): Promise<Payment & { replayed?: boolean }> {
      return (await applyReceipt(tenantId, invoiceId, data)).payment;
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
