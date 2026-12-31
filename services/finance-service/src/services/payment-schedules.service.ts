import { reconcileManualOrder } from '../lib/manual-order.js';
import { checkDocumentCurrency } from '../lib/settlement-engine.js';
import type { z } from 'zod';
import { quoteSnapshot } from './quotes.service.js';
import { fields } from './quote-pricing.js';
import type { Prisma, PaymentSchedule, PaymentMilestone } from '../../../../node_modules/.prisma/finance-client/index.js';
import { ConflictError, NotFoundError } from '@nexus/service-utils';
import type { SalesOrder } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { allocateSchedule, check, Money, milestoneTotals, type scheduleBody } from '../lib/settlement-engine.js';
import { recordSettlement, type SettlementTx } from '../lib/settlement-events.js';
import { withCreditGate } from '../use-cases/credit-gate.js';
import { generateInvoiceNumber } from './invoices.service.js';
import { calculateWithholding, allocateWithholding } from './withholding.service.js';

type Origin = 'order' | 'quote';
const include = { milestones: { orderBy: { position: 'asc' as const } } };
const orderFilter = (id: string, quoteId: string | null) => ({
  OR: [{ orderId: id }, ...(quoteId ? [{ quoteId }] : [])],
});

export async function readSchedule(db: FinancePrisma, tenantId: string, source: Origin, id: string) {
  const order = source === 'order' ? await db.salesOrder.findFirst({ where: { id, tenantId } }) : null;
  if (source === 'order' && !order) throw new NotFoundError('Order', id);
  return db.paymentSchedule.findFirst({
    where: { tenantId, ...(order ? orderFilter(order.id, order.quoteId) : { quoteId: id }) }, include,
  });
}

export async function createSchedule(
  db: FinancePrisma, tenantId: string, actorId: string, source: Origin, id: string, input: z.infer<typeof scheduleBody>,
  owners?: string[],
) {
  return db.$transaction(async tx => {
    const order = source === 'order';
    if (order) {
      await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
    } else {
      await tx.$queryRaw`SELECT id FROM "Quote" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
    }
    // The owner can change while waiting for the document lock.
    const where = { id, tenantId, ...(owners && { ownerId: { in: owners } }) };
    const document = order ? await tx.salesOrder.findFirst({ where }) : await tx.quote.findFirst({ where });
    if (!document) throw new NotFoundError(source, id);
    // A pending approver must decide on the same terms they reviewed. Adding
    // the first schedule is a terms change just like replacing one.
    check(document.status === 'DRAFT', 'Define milestones on a draft before requesting approval.');
    if ('pricingBreakdown' in document) {
      const pricing = fields(document.pricingBreakdown);
      check(!document.archivedAt && !document.supersededById && !document.sentAt && !document.acceptedAt,
        'Only an unsent, active draft can have a new payment schedule.');
      check(!document.approvalStatus && !document.approvedAt && !pricing.approvalRequestId && !pricing.approvedDecision,
        'Create a new draft revision before changing reviewed payment terms.');
      check(!await tx.serviceEstimate.findFirst({ where: { tenantId, quoteId: document.id } }),
        'Service estimates require completion approval. Invoice the released service order.');
    }
    const orderId = order ? id : null;
    const quoteId = 'quoteId' in document ? document.quoteId : id;
    const existing = await tx.paymentSchedule.findFirst({
      where: { tenantId, ...(order ? orderFilter(id, quoteId) : { quoteId: id }) },
    });
    check(!existing, 'A payment schedule already exists for this document.');
    const billed = await tx.invoice.findFirst({
      where: { tenantId, status: { not: 'VOID' }, ...(order ? { orderId: id } : { quoteId: id }) },
    });
    check(!billed, 'The document has already been invoiced.');
    const parts = allocateSchedule(input, document.total.toString(), document.currency);
    const schedule = await tx.paymentSchedule.create({
      data: {
        tenantId, orderId, quoteId, createdBy: actorId, total: document.total, currency: document.currency,
        milestones: { create: parts },
      }, include,
    });
    await recordSettlement(tx, tenantId, actorId, order ? 'order.updated' : 'quote.updated', id,
      { orderId, quoteId, paymentScheduleId: schedule.id,
        ...('quoteId' in document && { accountId: document.accountId, dealId: document.dealId,
          total: document.total.toString(), currency: document.currency, status: document.status }) });
    return schedule;
  });
}

type Plan = PaymentSchedule & { milestones: PaymentMilestone[] };

function planSnapshot(plan: Plan) {
  return {
    id: plan.id, currency: plan.currency, total: plan.total.toString(),
    milestones: plan.milestones.map(m => ({
      id: m.id, position: m.position, label: m.label, trigger: m.trigger,
      amount: m.amount.toString(), percentage: m.percentage?.toString() ?? null,
      dueAt: m.dueAt?.toISOString() ?? null,
    })),
  };
}

export async function reviseQuoteSchedule(
  db: FinancePrisma, tenantId: string, actorId: string, quoteId: string, owners: string[] | undefined,
  input: z.infer<typeof scheduleBody> & { scheduleId: string; expectedVersion: number },
) {
  return db.$transaction(async tx => {
    const key = { tenantId, id: quoteId };
    const quote = await tx.quote.findFirst({ where: { ...key, ...(owners && { ownerId: { in: owners } }) } });
    if (!quote) throw new NotFoundError('Quote', quoteId);
    if (quote.version !== input.expectedVersion) throw new ConflictError('Quote', 'version');
    check(['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(quote.status) &&
      !quote.archivedAt && !quote.supersededById && !quote.sentAt && !quote.acceptedAt,
      'Only an unsent, active quote can have a revised payment schedule.');
    const pricing = fields(quote.pricingBreakdown);
    check(!pricing.discountRequestId || quote.status !== 'PENDING_APPROVAL',
      'Finish the pending discount review before revising milestones.');
    const plan = await tx.paymentSchedule.findFirst({
      where: { tenantId, quoteId, id: input.scheduleId }, include,
    });
    if (!plan) throw new NotFoundError('PaymentSchedule', input.scheduleId);
    check(!plan.orderId && !plan.acceptedAt && !plan.deliveredAt && !plan.milestones.some(m => m.invoiceId),
      'This schedule is already in use. Its milestones cannot be replaced.');
    const linked = { where: { tenantId, quoteId }, select: { id: true } };
    check(!await tx.salesOrder.findFirst(linked) && !await tx.invoice.findFirst(linked),
      'An order or invoice already references this quote.');
    check(!await tx.quoteESignEnvelope.findFirst({
      where: { tenantId, quoteId, status: { in: ['DRAFT', 'SENT', 'VIEWED'] } }, select: { id: true },
    }), 'Void the signature request before revising milestones.');
    checkDocumentCurrency(quote.currency);
    const parts = allocateSchedule(input, quote.total.toString(), quote.currency);
    // The quote version binds rendered packages and approval callbacks. Advance
    // it in the same transaction so no old decision applies to the new terms.
    const changed = await tx.quote.updateMany({
      where: { tenantId, id: quoteId, ownerId: quote.ownerId, version: input.expectedVersion, status: quote.status },
      data: {
        version: { increment: 1 }, status: 'DRAFT',
        approvalRequired: quote.approvalRequired || quote.status !== 'DRAFT',
        approvalLevel: 0, approvalStatus: null, approvedById: null, approvedAt: null,
        pricingBreakdown: { ...pricing, approvalRequestId: null, approvalVersion: null,
          approvedDecision: null, discountRequestId: null } as Prisma.InputJsonValue,
      },
    });
    if (changed.count !== 1) throw new ConflictError('Quote', 'version');
    const revised = await tx.quote.findFirstOrThrow({ where: key });
    await tx.paymentMilestone.deleteMany({ where: { tenantId, scheduleId: plan.id, invoiceId: null } });
    const next = await tx.paymentSchedule.update({
      where: { tenantId, id: plan.id, quoteId, orderId: null, acceptedAt: null, deliveredAt: null },
      data: { currency: quote.currency, total: quote.total, milestones: { create: parts } }, include,
    });
    await tx.quoteRevision.create({ data: {
      tenantId, quoteId, version: revised.version, status: revised.status, createdById: actorId,
      reason: 'quote.payment_schedule_revised',
      snapshot: { ...fields(quoteSnapshot(revised)), previousSchedule: planSnapshot(plan),
        paymentSchedule: planSnapshot(next) } as Prisma.InputJsonObject,
    } });
    await recordSettlement(tx, tenantId, actorId, 'quote.updated', quoteId,
      { quoteId, paymentScheduleId: plan.id, version: revised.version, reason: 'payment_schedule_revised' });
    return next;
  }, { isolationLevel: 'Serializable' });
}

async function lockedSchedule(tx: SettlementTx, tenantId: string, orderId: string) {
  await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${orderId} FOR UPDATE`;
  const order = await tx.salesOrder.findFirst({ where: { tenantId, id: orderId } });
  if (!order) throw new NotFoundError('Order', orderId);
  const schedule = await tx.paymentSchedule.findFirst({ where: { tenantId, ...orderFilter(orderId, order.quoteId) }, include });
  if (!schedule) return null;
  reconcileManualOrder(order);
  check(!schedule.orderId || schedule.orderId === order.id, 'Schedule is already linked to another order.');
  check(order.currency === schedule.currency && order.total.eq(schedule.total), 'Order and payment schedule totals differ.');
  check(['CONFIRMED', 'FULFILLING', 'FULFILLED'].includes(order.status), 'Order is not billable.');
  check(!(await tx.invoice.findFirst({ where: { tenantId, orderId, paymentMilestoneId: null, status: { not: 'VOID' } } })),
    'The order has already been invoiced in full.');
  return { order, schedule };
}

function totals(order: SalesOrder, before: InstanceType<typeof Money>, amount: string) {
  return milestoneTotals({
    currency: order.currency, total: order.total.toString(), subtotal: order.subtotal.toString(),
    discountAmount: order.discountAmount.toString(), taxAmount: order.taxAmount.toString(),
  }, before, new Money(amount));
}

async function issue(
  tx: SettlementTx, tenantId: string, actorId: string, order: SalesOrder, part: { id: string; label: string },
  amounts: ReturnType<typeof totals>, dueDate: Date, expectedNet?: string
) {
  const { net, ...money } = amounts;
  const fields = order.customFields && typeof order.customFields === 'object' && !Array.isArray(order.customFields)
    ? order.customFields : {};
  const { ratePercent, ...wht } = await calculateWithholding(tx, tenantId, fields, money.subtotal, money.discountAmount, order.currency);
  const payable = new Money(money.total).minus(wht.withholdingAmount.toString()).toString();
  check(!expectedNet || payable === expectedNet, 'Withholding changed. Retry the milestone.');
  const line = {
    description: part.label, quantity: 1, unitPrice: net, taxAmount: money.taxAmount, lineTotal: money.total,
    taxPercent: new Money(net).gt(0) ? new Money(money.taxAmount).times(100).div(net).toFixed(8) : '0',
  };
  checkDocumentCurrency(order.currency);
  const invoice = await tx.invoice.create({ data: {
    tenantId, accountId: order.accountId, orderId: order.id, quoteId: order.quoteId,
    invoiceNumber: await generateInvoiceNumber(tx, tenantId), currency: order.currency,
    paymentMilestoneId: part.id, dueDate, status: 'DRAFT', ...money, ...wht,
    customFields: { ...fields, sourceOrderId: order.id, sourceOrderNumber: order.orderNumber },
    lineItems: allocateWithholding([line], wht.withholdingAmount, ratePercent, order.currency),
  } });
  await tx.paymentMilestone.update({ where: { id_tenantId: { tenantId, id: part.id } }, data: { invoiceId: invoice.id } });
  const detail = {
    invoiceId: invoice.id, orderId: order.id, quoteId: order.quoteId, accountId: order.accountId,
    paymentMilestoneId: part.id, dueDate: dueDate.toISOString(), currency: order.currency,
    total: new Money(money.total).toNumber(), totalExact: money.total,
  };
  await recordSettlement(tx, tenantId, actorId, 'milestone.due', part.id, detail);
  await recordSettlement(tx, tenantId, actorId, 'invoice.created', invoice.id, detail);
  return invoice;
}

// Confirmation and delivery are already inside the order credit gate.
export async function processOrderMilestones(
  tx: SettlementTx, tenantId: string, orderId: string, actorId: string,
  trigger: 'ON_ACCEPTANCE' | 'ON_DELIVERY', now = new Date()
) {
  const locked = await lockedSchedule(tx, tenantId, orderId);
  if (!locked) return;
  const { order, schedule } = locked;
  const quote = !schedule.acceptedAt && order.quoteId
    ? await tx.quote.findFirst({ where: { tenantId, id: order.quoteId }, select: { acceptedAt: true } })
    : null;
  // An order can be drafted long before confirmation. Start the net clock at acceptance.
  const acceptedAt = schedule.acceptedAt ?? quote?.acceptedAt ?? now;
  const deliveredAt = schedule.deliveredAt ?? (trigger === 'ON_DELIVERY' ? now : null);
  await tx.paymentSchedule.update({ where: { id_tenantId: { id: schedule.id, tenantId } },
    data: { orderId, acceptedAt, deliveredAt } });
  let before = new Money(0);
  for (const part of schedule.milestones) {
    const due = part.dueAt ?? (part.trigger === 'ON_DELIVERY' ? deliveredAt :
      part.trigger === 'ON_ACCEPTANCE' ? acceptedAt :
      part.trigger === 'NET_30_ACCEPTANCE' ? new Date(acceptedAt.getTime() + 30 * 86_400_000) : null);
    if (!part.dueAt && due) await tx.paymentMilestone.update({
      where: { id_tenantId: { tenantId, id: part.id } }, data: { dueAt: due },
    });
    if (!part.invoiceId && due && due <= now) {
      await issue(tx, tenantId, actorId, order, part, totals(order, before, part.amount.toString()), due);
    }
    before = before.plus(part.amount.toString());
  }
  check(before.eq(order.total.toString()), 'Milestones do not reconcile to the confirmed order.');
}

export async function runDueMilestones(db: FinancePrisma, tenantId: string, orderId: string, actorId: string, now = new Date()) {
  const schedule = await db.paymentSchedule.findFirst({ where: { orderId, tenantId }, include });
  const order = await db.salesOrder.findFirst({ where: { id: orderId, tenantId } });
  if (!order || !schedule?.acceptedAt) throw new NotFoundError('Confirmed payment schedule', orderId);
  let before = new Money(0);
  for (const part of schedule.milestones) {
    const offset = before;
    before = before.plus(part.amount.toString());
    if (!part.dueAt || part.dueAt > now || part.invoiceId) continue;
    const split = totals(order, offset, part.amount.toString());
    const wht = await calculateWithholding(db, tenantId, order.customFields, split.subtotal, split.discountAmount, order.currency);
    const amount = new Money(split.total).minus(wht.withholdingAmount.toString()).toString();
    await withCreditGate(db, {
      tenantId, accountId: order.accountId, actorId, entityType: 'INVOICE', orderId,
      currency: order.currency, amount, orderAmount: split.total,
    }, async tx => {
      const locked = await lockedSchedule(tx, tenantId, orderId);
      const live = locked?.schedule.milestones.find(row => row.id === part.id);
      check(locked && live?.dueAt && live.dueAt <= now, 'The milestone changed. Refresh and retry.');
      if (live.invoiceId) return;
      check(locked.order.accountId === order.accountId, 'The order account changed. Retry the milestone.');
      await issue(tx, tenantId, actorId, locked.order, live,
        totals(locked.order, offset, live.amount.toString()), live.dueAt, amount);
    }, async tx => {
      const issued = await tx.invoice.findFirst({
        where: { tenantId, accountId: order.accountId, orderId, paymentMilestoneId: part.id },
        select: { id: true },
      });
      return issued ? { value: undefined } : null;
    });
  }
  return readSchedule(db, tenantId, 'order', orderId);
}
