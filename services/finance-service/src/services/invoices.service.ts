import { reconcileManualOrder } from '../lib/manual-order.js';
import { lockDepositOrder, applyAdvances, decideAdvance, recordAdvance } from './service-advances.js';
import { verifyServiceClearance, assertServiceBilling, reconcileServiceDelivery } from './service-estimates.js';
import { resolveIssuer } from '../lib/issuer.js';
import { postLockedCredit } from './invoice-credits.js';
import { checkDocumentCurrency, precision, check, checkOrderAmounts } from '../lib/settlement-engine.js';
import { Decimal } from 'decimal.js';
import type { PaginatedResult } from '@nexus/shared-types';
import {
  BusinessRuleError,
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
import { applyLockedReceipt, lockInvoice } from './receipt-ledger.js';
import { calculateWithholding, balances, taxScope, allocateWithholding } from './withholding.service.js';
import { withCreditGate } from '../use-cases/credit-gate.js';
import { roundMoney as round } from '../lib/money.js';
import { assertStatusUpdate, assertTransition } from '../lib/revenue-state.js';

// Fulfillment can advance before the confirmation event reaches the relay.
// Automation and manual drafting must agree on the current order state.
export function canInvoiceOrder(status: string) {
  return ['CONFIRMED', 'FULFILLING', 'FULFILLED', 'CLOSED'].includes(status);
}

// A foreign key alone does not establish that the customer owns this
// subscription. Validate the binding both on intake and again on issuance.
async function verifyInvoiceSource(
  tx: Prisma.TransactionClient, tenantId: string,
  source: { accountId: string; currency: string; subscriptionId?: string | null; contractId?: string | null },
) {
  const scope = { tenantId, accountId: source.accountId, currency: source.currency };
  let contractId = source.contractId ?? null;
  if (source.subscriptionId) {
    const sub = await tx.subscription.findFirst({
      where: { ...scope, id: source.subscriptionId, status: 'ACTIVE' },
      select: { contractId: true },
    });
    if (!sub || (contractId && contractId !== sub.contractId)) {
      throw new BusinessRuleError('Choose an active subscription for this customer, currency and contract.');
    }
    contractId = sub.contractId;
  }
  if (contractId && !await tx.contract.findFirst({
    where: { ...scope, id: contractId, status: 'ACTIVE', deletedAt: null }, select: { id: true },
  })) {
    throw new BusinessRuleError('Choose an active contract for this customer and currency.');
  }
  return contractId;
}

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

function computeTotals(items: InvoiceLineItemInput[], currency: string): InvoiceTotals {
  const roundMoney = (value: Decimal) => round(value, currency);
  let subtotal = new Decimal(0);
  let discountTotal = new Decimal(0);
  let taxTotal = new Decimal(0);

  for (const item of items) {
    check(new Decimal(item.unitPrice).dp() <= precision(currency), 'Unit price exceeds the currency precision.');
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
  if (!total.isFinite() || total.lt(0) || total.gte('10000000000000')) throw new BusinessRuleError('Invoice total is out of range.');
  return {
    subtotal: roundedSubtotal,
    discountAmount: roundedDiscount,
    taxAmount: roundedTax,
    total,
  };
}

function toPrismaDecimal(d: Decimal): Prisma.Decimal {
  return new Prisma.Decimal(d.toString());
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
  _sum: { creditedAmount?: { toString(): string } | null; withholdingAmount: { toString(): string } | null; pendingChequeAmount: { toString(): string } | null; total: { toString(): string } | null; paidAmount: { toString(): string } | null };
}>): CurrencyBalance[] {
  const balances = new Map<string, CurrencyBalance>();
  for (const { currency, status, _sum } of groups) {
    const zero = new Decimal(0).toFixed(precision(currency));
    const balance = balances.get(currency) ?? { currency, outstanding: zero, collected: zero };
    const net = new Decimal(_sum.total?.toString() ?? '0').minus(_sum.withholdingAmount?.toString() ?? 0).minus(_sum.creditedAmount?.toString() ?? 0);
    const paid = status === 'PAID' && _sum.paidAmount === null ? net : new Decimal(_sum.paidAmount?.toString() ?? '0');
    if (status !== 'DRAFT') {
      balance.collected = paid.plus(balance.collected).toFixed(precision(currency));
    }
    if (['SENT', 'OVERDUE', 'PARTIAL'].includes(status)) {
      balance.outstanding = net.minus(paid).minus(_sum.pendingChequeAmount?.toString() ?? 0).plus(balance.outstanding).toFixed(precision(currency));
    }
    balances.set(currency, balance);
  }
  return [...balances.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

export function createInvoicesService(
  prisma: FinancePrisma,
  _producer: NexusProducer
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
      const invoice = await lockInvoice(tx, tenantId, id);
      return fn(tx, invoice);
    });
  }

  async function ensureVoidable(tx: Prisma.TransactionClient, invoice: Invoice) {
    if (invoice.orderId && invoice.quoteId && await tx.serviceAdvance.count({where:{tenantId: invoice.tenantId,invoiceId: invoice.id,status:{ in:['PENDING','VERIFIED','REFUND_PENDING'] }}})) throw new BusinessRuleError('Cancel service deposits before voiding.');
    if (invoice.creditedAmount?.gt(0)) throw new BusinessRuleError('Reverse outstanding credits before voiding.');
    if (invoice.submissionState || invoice.clearedAt) throw new BusinessRuleError('Reconcile the tax submission before correcting this invoice.');
    if (invoice.status === 'PAID') throw new BusinessRuleError('Cannot void a paid invoice');
    assertTransition('invoice', invoice.status, 'VOID');
    if (invoice.status === 'PARTIAL' || new Decimal(invoice.paidAmount?.toString() ?? 0).gt(0) ||
        new Decimal(invoice.pendingChequeAmount?.toString() ?? 0).gt(0) ||
        await tx.payment.count({ where: { tenantId: invoice.tenantId, invoiceId: invoice.id, status: 'COMPLETED' } })) {
      throw new BusinessRuleError('Cannot void an invoice with recorded payments. Reconcile the receipts first.');
    }
  }

  async function voidLocked(tx: Prisma.TransactionClient, invoice: Invoice) {
    if (invoice.status === 'VOID') return invoice;
    await ensureVoidable(tx, invoice);
    const { tenantId, id, accountId } = invoice;
    const voidedAt = new Date();
    const updated = await tx.invoice.update({ where: { id, tenantId }, data: { status: 'VOID', voidedAt } });
    await outbox.schedule(tx as never, {
      topic: TOPICS.INVOICES, tenantId, aggregateId: id, correlationId: 'invoice.voided:' + id,
      headers: { eventType: 'invoice.voided', source: 'finance-service', tenantId },
      payload: { invoiceId: id, accountId, previousStatus: invoice.status, voidedAt: voidedAt.toISOString() },
    });
    return updated;
  }

  function applyReceipt(tenantId: string, invoiceId: string, input?: RecordPaymentInput, actor?: string) {
    return withInvoice(tenantId, invoiceId, (tx, invoice) => applyLockedReceipt(tx, outbox, invoice, input, actor));
  }

  async function createdEvent(tx: Prisma.TransactionClient, row: Invoice) {
    await outbox.schedule(tx as never, {
      topic: TOPICS.INVOICES, tenantId: row.tenantId, aggregateId: row.id,
      correlationId: 'invoice.created:' + row.id,
      headers: { eventType: 'invoice.created', source: 'finance-service', tenantId: row.tenantId },
      payload: {
        invoiceId: row.id, accountId: row.accountId, orderId: row.orderId ?? null, quoteId: row.quoteId ?? null,
        total: new Decimal(balances(row).netPayableAmount).toNumber(), currency: row.currency,
        dueDate: (row.dueDate ?? row.createdAt).toISOString(),
        billingInvoiceId: row.externalInvoiceId ?? undefined,
      },
    });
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
    orderAdvance(tenantId:string,id:string,actor:string,command:Parameters<typeof recordAdvance>[4]) {
      return prisma.$transaction(async tx => recordAdvance(tx,outbox,await lockDepositOrder(tx,tenantId,id),actor,command));
    },
    orderDecision(tenantId:string,id:string,actor:string,advanceId:string,command:Parameters<typeof decideAdvance>[5]) {
      return prisma.$transaction(async tx => decideAdvance(tx,outbox,await lockDepositOrder(tx,tenantId,id),actor,advanceId,command));
    },
    recordAdvance(tenantId:string,id:string,actor:string,command:Parameters<typeof recordAdvance>[4]) {
      return withInvoice(tenantId,id,(tx,invoice)=>recordAdvance(tx,outbox,invoice,actor,command));
    },
    decideAdvance(tenantId:string,id:string,actor:string,advanceId:string,command:Parameters<typeof decideAdvance>[5]) {
      return withInvoice(tenantId,id,(tx,invoice)=>decideAdvance(tx,outbox,invoice,actor,advanceId,command));
    },
    postCredit(tenantId: string, id: string, actor: string, command: Parameters<typeof postLockedCredit>[4]) {
      return withInvoice(tenantId, id, (tx, invoice) => postLockedCredit(tx, outbox, invoice, actor, command));
    },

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
          _sum: { creditedAmount: true, total: true, paidAmount: true, pendingChequeAmount: true, withholdingAmount: true },
        }),
        prisma.invoice.groupBy({
          by: ['currency', 'status'],
          where: { AND: [where, { status: 'PAID', paidAmount: null }] },
          _sum: { creditedAmount: true, total: true, paidAmount: true, pendingChequeAmount: true, withholdingAmount: true },
        }),
      ]);
      return { ...toPaginatedResult(rows.map(row => ({ ...row, ...balances(row), withholdingAmount: row.withholdingAmount, pendingChequeAmount: row.pendingChequeAmount })), total, pagination.page, pagination.limit), balances: summarizeInvoices([...groups, ...legacyPaid]) };
    },

    async getInvoiceById(tenantId: string, id: string) {
      return prisma.invoice.findFirst({
        where: { id, tenantId },
        include: { payments: true },
      });
    },

    async createInvoice(
      tenantId: string,
      data: CreateInvoiceInput,
      actorId?: string
    ): Promise<Invoice> {
      checkDocumentCurrency(data.currency);
      if (data.lineItems.length === 0) {
        throw new BusinessRuleError('Invoice must have at least one line item');
      }
      const totals = computeTotals(data.lineItems, data.currency);

      // BL-04: allocate the invoice number and insert atomically so concurrent
      // creates never collide and a failed insert never burns a number.
      const { ratePercent, ...wht } = await calculateWithholding(prisma, tenantId, data.customFields, totals.subtotal, totals.discountAmount, data.currency);
      return withCreditGate(prisma, {
        tenantId, accountId: data.accountId, actorId, entityType: 'INVOICE', currency: data.currency,
        amount: totals.total.minus(wht.withholdingAmount.toString()).toFixed(precision(data.currency)),
      }, async tx => {
        const contractId = await verifyInvoiceSource(tx, tenantId, data);
        const invoiceNumber = await generateInvoiceNumber(tx, tenantId);
        const invoice = await tx.invoice.create({
          data: {
            tenantId,
            accountId: data.accountId,
            subscriptionId: data.subscriptionId ?? null,
            contractId,
            invoiceNumber,
            status: 'DRAFT',
            currency: data.currency,
            subtotal: toPrismaDecimal(totals.subtotal),
            discountAmount: toPrismaDecimal(totals.discountAmount),
            taxAmount: toPrismaDecimal(totals.taxAmount),
            total: toPrismaDecimal(totals.total),
            dueDate: data.dueDate ? new Date(data.dueDate) : null,
            ...wht,
            lineItems: allocateWithholding(data.lineItems, wht.withholdingAmount, ratePercent, data.currency),
            notes: data.notes ?? null,
            customFields: data.customFields as Prisma.InputJsonValue,
          },
        });
        return createdEvent(tx, invoice);
      });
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
      opts: { dueDate?: string; notes?: string } = {},
      actorId?: string,
      onCreated?: () => void,
    ): Promise<Invoice> {
      // Coalesce concurrent calls for the SAME order onto one in-flight promise.
      // The get/set below must stay synchronous (no await between them) so a
      // second concurrent caller observes the first's entry before it can start
      // its own create.
      const key = `${tenantId}:${orderId}`;
      const inflight = inflightInvoiceByOrder.get(key);
      if (inflight) return inflight;

      let inserted = false;
      const promise = (async (): Promise<Invoice> => {
        const order = await prisma.salesOrder.findFirst({
          where: { id: orderId, tenantId },
        });
        if (!order) throw new NotFoundError('SalesOrder', orderId);

        checkDocumentCurrency(order.currency);
        if (precision(order.currency) !== 2) checkOrderAmounts(order);
        reconcileManualOrder(order);
        const scheduled = await prisma.paymentSchedule.findFirst({
          where: { tenantId, OR: [{ orderId }, ...(order.quoteId ? [{ quoteId: order.quoteId }] : [])] },
        });
        if (scheduled) throw new BusinessRuleError('Use the payment schedule to invoice this order.');

        // Idempotency: don't re-invoice an order that already has a live invoice.
        const existing = await prisma.invoice.findFirst({
          where: { tenantId, orderId, status: { not: 'VOID' } },
        });
        if (existing) return existing;

        if (!canInvoiceOrder(order.status)) {
          throw new BusinessRuleError('Order must be confirmed before invoicing');
        }
        const { ratePercent, ...wht } = await calculateWithholding(prisma, tenantId, order.customFields, order.subtotal, order.discountAmount, order.currency);
        const source = order.quoteId
          ? await prisma.quote.findFirst({ where: { tenantId, id: order.quoteId }, select: { paymentTerms: true, serviceEstimate: true } })
          : null;
        const terms = source?.paymentTerms?.trim().toUpperCase();
        const days = terms === 'PREPAID' ? 0 : /^NET_\d{1,3}$/.test(terms ?? '') ? Number(terms?.slice(4)) : null;
        const dueDate = opts.dueDate ? new Date(opts.dueDate) : days !== null ? new Date(Date.now() + days * 86400000) : null;
        return withCreditGate(prisma, {
          tenantId, accountId: order.accountId, actorId, orderId, entityType: 'INVOICE', currency: order.currency,
          amount: new Decimal(order.total.toString()).minus(wht.withholdingAmount.toString()).toFixed(precision(order.currency)),
        }, async tx => {
          await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE id = ${orderId} AND "tenantId" = ${tenantId} FOR UPDATE`;
          const current = await tx.salesOrder.findFirst({ where: { id: orderId, tenantId, updatedAt: order.updatedAt } });
          if (!current || !canInvoiceOrder(current.status)) {
            throw new BusinessRuleError('The order changed. Refresh it before invoicing.');
          }
          assertServiceBilling(current, source?.serviceEstimate);
          if (source?.serviceEstimate) await reconcileServiceDelivery(tx, current);
          if (await tx.paymentSchedule.findFirst({
            where: { tenantId, OR: [{ orderId }, ...(order.quoteId ? [{ quoteId: order.quoteId }] : [])] },
          })) throw new BusinessRuleError('Use the payment schedule to invoice this order.');
          const prior = await tx.invoice.findFirst({ where: { tenantId, orderId, status: { not: 'VOID' } } });
          if (prior) return prior;
          const invoiceNumber = await generateInvoiceNumber(tx, tenantId);
          const invoice = await tx.invoice.create({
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
              dueDate,
              ...wht,
              lineItems: allocateWithholding(order.lineItems, wht.withholdingAmount, ratePercent, order.currency),
              notes: opts.notes ?? null,
              customFields: {
                ...taxScope(order.customFields),
                sourceOrderId: order.id,
                sourceOrderNumber: order.orderNumber,
                sourceQuoteId: order.quoteId ?? null,
              } as Prisma.InputJsonValue,
            },
          });
          if (source?.serviceEstimate) {
            const where = {tenantId,orderId,invoiceId:null,status:{in:['PENDING','VERIFIED','REFUND_PENDING']}};
            const deposits = await tx.serviceAdvance.findMany({where});
            if (deposits.some(d=>d.status !== 'VERIFIED' || d.currency !== invoice.currency) ||
                deposits.reduce((sum,d)=>sum.plus(d.amount.toString()),new Decimal(0)).gt(balances(invoice).outstandingAmount))
              throw new BusinessRuleError('Resolve outstanding service deposits before invoicing.');
            await tx.serviceAdvance.updateMany({where:{tenantId,orderId,invoiceId:null,status:'VERIFIED'},data:{invoiceId:invoice.id}});
          }
          inserted = true;
          return createdEvent(tx, invoice);
        });
      })();

      inflightInvoiceByOrder.set(key, promise);
      try {
        const result = await promise;
        if (inserted) onCreated?.();
        return result;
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
        if (existing.paymentMilestoneId && data.lineItems) {
          throw new BusinessRuleError('Milestone invoice lines are fixed by the payment schedule.');
        }
        if (existing.status !== 'DRAFT' && data.lineItems) {
          throw new BusinessRuleError('Only draft invoice lines can be modified');
        }

        // A status arriving on a generic update is still a lifecycle move: DRAFT →
        // PAID without a payment, PAID → DRAFT, un-voiding a void invoice. The
        // table in lib/revenue-state.ts owns the legal moves; this route may not
        // reach a human-only state (PAID) at all.
        if (data.status !== undefined && data.status !== existing.status) {
          assertStatusUpdate('invoice', existing.status, data.status);
          if (data.status === 'OVERDUE') throw new BusinessRuleError('Overdue status is derived from the due date.');
          if (data.status === 'VOID') {
            if (Object.keys(data).some(key => key !== 'status')) throw new BusinessRuleError('Void without editing the invoice.');
            return voidLocked(tx, existing);
          }
          if (existing.status === 'VOID') {
            throw new BusinessRuleError('A voided invoice cannot be reopened');
          }
          if (data.status === 'PARTIAL') {
            throw new BusinessRuleError(
              'PARTIAL is derived from recorded payments, not set directly'
            );
          }
        }

        if (data.status === 'SENT' && existing.status !== 'SENT') {
          throw new BusinessRuleError('Use the send action to issue an invoice.');
        }
        if ((existing.status !== 'DRAFT' || existing.issuedAt || existing.submissionState || existing.clearedAt) &&
            Object.keys(data).some(key => key !== 'status')) {
          throw new BusinessRuleError('Issued and submitted invoice details are fixed. Use a correction.');
        }
        if (data.status === existing.status && Object.keys(data).length === 1) return existing;
        const scopeChanged = data.customFields !== undefined &&
          JSON.stringify(taxScope(data.customFields)) !== JSON.stringify(taxScope(existing.customFields));
        if (existing.orderId && (scopeChanged || data.lineItems)) throw new BusinessRuleError('Order-derived lines and tax scope are fixed.');
        if (scopeChanged && existing.status !== 'DRAFT') throw new BusinessRuleError('Issued invoice tax scope is fixed.');
        const update: Prisma.InvoiceUncheckedUpdateInput = {};
        if (data.status !== undefined) update.status = data.status;
        if (data.dueDate !== undefined) {
          update.dueDate = data.dueDate ? new Date(data.dueDate) : null;
        }
        if (data.notes !== undefined) update.notes = data.notes;
        if (data.customFields !== undefined) {
          update.customFields = data.customFields as Prisma.InputJsonValue;
        }
        if (data.lineItems !== undefined) {
          const totals = computeTotals(data.lineItems, existing.currency);

          update.subtotal = toPrismaDecimal(totals.subtotal);
          update.discountAmount = toPrismaDecimal(totals.discountAmount);
          update.taxAmount = toPrismaDecimal(totals.taxAmount);
          update.total = toPrismaDecimal(totals.total);
        }
        if (data.lineItems || scopeChanged) {
          const totals = data.lineItems ? computeTotals(data.lineItems, existing.currency) : existing;
          const { ratePercent, ...wht } = await calculateWithholding(tx, tenantId, data.customFields ?? existing.customFields,
            totals.subtotal, totals.discountAmount, existing.currency);
          Object.assign(update, wht);
          update.lineItems = allocateWithholding(data.lineItems ?? existing.lineItems, wht.withholdingAmount, ratePercent, existing.currency);
        }
        return tx.invoice.update({ where: { id, tenantId }, data: update });
      });
    },

    async sendInvoice(tenantId: string, id: string, actorId?: string, timeZone?: string): Promise<Invoice> {
      const snapshot = await loadOrThrow(tenantId, id);
      if (snapshot.status !== 'DRAFT') throw new BusinessRuleError('Only draft invoices can be sent');
      checkDocumentCurrency(snapshot.currency);
      const amount = balances(snapshot).netPayableAmount;
      return withCreditGate(prisma, {
        tenantId, accountId: snapshot.accountId, entityType: 'INVOICE', entityId: id, orderId: snapshot.orderId ?? undefined,
        actorId, amount, currency: snapshot.currency,
        orderAmount: snapshot.paymentMilestoneId ? snapshot.total.toString() : undefined,
      }, async tx => {
        const existing = await lockInvoice(tx, tenantId, id);
        if (existing.status !== 'DRAFT' || balances(existing).netPayableAmount !== amount ||
            existing.total.toString() !== snapshot.total.toString() || existing.orderId !== snapshot.orderId) {
          throw new BusinessRuleError('The invoice changed. Refresh it before issuing.');
        }
        await verifyInvoiceSource(tx, tenantId, existing);
        if (existing.orderId && !existing.quoteId) {
          // A draft created before the line checks shipped must still be safe to issue.
          await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${existing.orderId} FOR UPDATE`;
          const order=await tx.salesOrder.findFirst({where:{tenantId,id:existing.orderId}});
          check(order && !order.quoteId && canInvoiceOrder(order.status) && order.accountId===existing.accountId &&
            order.currency===existing.currency, 'Review the originating manual order before issuing.');
          reconcileManualOrder(order);
          if (!existing.paymentMilestoneId) {
            reconcileManualOrder({...existing,customFields:order.customFields});
            check(order.total.eq(existing.total) && order.subtotal.eq(existing.subtotal) &&
              order.discountAmount.eq(existing.discountAmount) && order.taxAmount.eq(existing.taxAmount),
              'The invoice differs from the manual order.');
          }
        }
        let applyDeposits = false;
        if (existing.quoteId) {
          const release = await tx.serviceEstimate.findFirst({ where: { tenantId, quoteId: existing.quoteId } });
          if (release) {
            if (!existing.orderId || existing.orderId !== release.orderId || existing.accountId !== release.accountId) {
              throw new BusinessRuleError('Review the approved service order before issuing.');
            }
            await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${existing.orderId} FOR UPDATE`;
            const order = await tx.salesOrder.findFirstOrThrow({ where: { tenantId, id: existing.orderId } });
            assertServiceBilling(order, release);
            await verifyServiceClearance(release);
            applyDeposits = true;
            await reconcileServiceDelivery(tx, order);
            check(order.accountId === existing.accountId && order.currency === existing.currency &&
              order.total.eq(existing.total) && order.taxAmount.eq(existing.taxAmount) &&
              order.subtotal.eq(existing.subtotal) && order.discountAmount.eq(existing.discountAmount),
              'Service invoice differs from the approved order.');
          }
        }
        assertTransition('invoice', existing.status, 'SENT');
        if (existing.submissionState && existing.submissionState !== 'CLEARED') {
          throw new BusinessRuleError('Reconcile tax clearance before sending the invoice.');
        }
        const sentAt = new Date();
        const issuedAt = existing.issuedAt ?? sentAt;
        const updated = await tx.invoice.update({ where: { id, tenantId }, data: {
          status: 'SENT', issuedAt, sentAt,
          ...(!existing.issuedAt && { issuerSnapshot: await resolveIssuer(tx, tenantId, existing.customFields, timeZone) }),
        } });
        await outbox.schedule(tx as never, {
          topic: TOPICS.INVOICES, tenantId, aggregateId: id, correlationId: 'invoice.sent:' + id,
          headers: { eventType: 'invoice.sent', source: 'finance-service', tenantId },
          payload: { invoiceId: id, accountId: updated.accountId, currency: updated.currency, total: new Decimal(amount).toNumber(),
            issuedAt: issuedAt.toISOString(), sentAt: sentAt.toISOString() },
        });
        return applyDeposits ? applyAdvances(tx,outbox,updated) : updated;
      });
    },

    async markPaid(tenantId: string, id: string, actor?: string): Promise<Invoice> {
      return (await applyReceipt(tenantId, id, undefined, actor)).updated;
    },

    async voidInvoice(tenantId: string, id: string): Promise<Invoice> {
      return withInvoice(tenantId, id, voidLocked);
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
