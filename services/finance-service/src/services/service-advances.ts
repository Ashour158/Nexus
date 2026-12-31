import { verifyBeforeService } from './service-estimates.js';
import { z } from 'zod';
import { ConflictError, NotFoundError } from '@nexus/service-utils';
import { TOPICS } from '@nexus/kafka';
import type { OutboxWriter } from '@nexus/outbox';
import type { Invoice, SalesOrder, Prisma, ServiceAdvance } from '../../../../node_modules/.prisma/finance-client/index.js';
import { check, Money, precision } from '../lib/settlement-engine.js';
import { balances } from './withholding.service.js';
import { applyLockedReceipt } from './receipt-ledger.js';

export const advanceInput = z.object({
  reference: z.string().trim().regex(/^[A-Za-z0-9._-]{4,64}$/).transform(s => s.toUpperCase()),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount: z.string().regex(/^\d{1,13}(\.\d{1,3})?$/),
  receivedAt: z.string().datetime({ offset: true }),
}).strict();
export const decisionInput = z.discriminatedUnion('decision',[z.object({
  decision: z.enum(['VERIFIED','CANCELLED','REFUNDED']), reason: z.string().trim().min(3).max(300),
}).strict(), z.object({
  decision:z.literal('REFUND_PENDING'), reason:z.string().trim().min(3).max(300),
  refundReference:advanceInput.shape.reference, refundAt:advanceInput.shape.receivedAt,
}).strict()]);

type Source = Invoice | SalesOrder;
function scope(source: Source) {
  return 'invoiceNumber' in source ? { invoiceId: source.id } : { orderId: source.id, invoiceId:null };
}
export async function lockDepositOrder(tx: Tx, tenantId:string, id:string) {
  await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
  const order = await tx.salesOrder.findFirst({where:{tenantId,id}});
  if (!order?.quoteId || !await tx.serviceEstimate.findFirst({where:{tenantId,quoteId:order.quoteId,accountId:order.accountId}}))
    throw new NotFoundError('Service order',id);
  return order;
}

type Tx = Prisma.TransactionClient;

// The caller holds the same SalesOrder row lock as recording and review.
// Refunded or rejected entries remain in the ledger as immutable evidence.
// A partial cancellation keeps the delivered balance billable. Carry forward
// only independently verified, unapplied funds covered by that balance.
export async function requireCoveredAdvances(tx: Pick<Tx,'serviceAdvance'>, tenantId:string, orderId:string, currency:string, total:string) {
  const rows=await tx.serviceAdvance.findMany({
    where:{tenantId,orderId,status:{notIn:['CANCELLED','REFUNDED']}},
  });
  check(rows.every(row=>row.status==='VERIFIED' && row.verifiedBy && row.verifiedBy!==row.recordedBy &&
      !row.invoiceId && row.currency===currency) &&
    rows.reduce((sum,row)=>sum.plus(row.amount.toString()),new Money(0)).lte(total),
    'Reconcile service deposits against the delivered balance before cancelling the remainder.');
}

export async function requireSettledAdvances(tx: Pick<Tx, 'serviceAdvance'>, tenantId: string, orderId: string) {
  const unresolved = await tx.serviceAdvance.findFirst({
    where: { tenantId, orderId, status: { notIn: ['CANCELLED', 'REFUNDED'] } },
    select: { id: true },
  });
  check(!unresolved, 'Reconcile all service deposits and verify bank refunds before cancelling an order or its remainder.');
}
export async function serviceInvoice(tx: Pick<Tx,'serviceEstimate'>, invoice: Invoice) {
  if (!invoice.orderId || !invoice.quoteId) return false;
  const release = await tx.serviceEstimate.findFirst({
    where: { tenantId: invoice.tenantId, accountId: invoice.accountId, orderId: invoice.orderId,
      quoteId: invoice.quoteId, approvedAt: { not: null } }, select: { id: true },
  });
  return Boolean(release);
}

async function audit(tx: Tx, outbox: OutboxWriter, row: ServiceAdvance, actorId: string) {
  const { tenantId, id, status, currency, amount, invoiceId, paymentId } = row;
  const eventType = 'invoice.advance.' + status.toLowerCase();
  await outbox.schedule(tx as never, {
    topic: TOPICS.INVOICES, tenantId, aggregateId: invoiceId ?? row.orderId!, correlationId: eventType + ':' + id,
    headers: { eventType, source: 'finance-service', tenantId },
    payload: { invoiceId, orderId:row.orderId, advanceId: id, actorId, paymentId, amount: amount.toFixed(precision(currency)), currency },
  });
  return { advance: row, replayed: false };
}

// All entry points run inside the same tenant-scoped invoice lock as payment and issue.
export async function recordAdvance(tx: Tx, outbox: OutboxWriter, invoice: Source, actor: string,
  input: z.infer<typeof advanceInput>) {
  const { tenantId, currency } = invoice;
  const target = scope(invoice);
  const receivedAt = new Date(input.receivedAt);
  const amount = new Money(input.amount);
  check(currency === input.currency && amount.gt(0) && amount.dp() <= precision(currency) && receivedAt <= new Date(),
    'Check the deposit currency, amount and receipt date.');
  const { reference } = input;
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${tenantId + ':advance:' + reference}, 0))`;
  const previous = await tx.serviceAdvance.findFirst({ where: { tenantId, reference } });
  if (previous) {
    if ((target.orderId ? previous.orderId !== target.orderId : previous.invoiceId !== target.invoiceId) || previous.recordedBy !== actor || !previous.amount.eq(input.amount) ||
        previous.receivedAt.getTime() !== receivedAt.getTime()) throw new ConflictError('Deposit','Bank reference already used');
    return { advance: previous, replayed: true };
  }
  const draft = 'invoiceNumber' in invoice;
  if (draft) {
    check(invoice.status === 'DRAFT' && await serviceInvoice(tx, invoice), 'Choose an approved draft service invoice.');
  } else {
    const quote = await tx.quote.findFirst({where:{tenantId,id:invoice.quoteId!,accountId:invoice.accountId}});
    check(quote?.acceptedAt && quote.status === 'CONVERTED' && (!quote.approvalRequired || quote.approvalStatus === 'APPROVED') &&
      quote.currency === currency && !invoice.total.gt(quote.total) &&
      ['CONFIRMED','FULFILLING','FULFILLED','CLOSED'].includes(invoice.status) &&
      !await tx.invoice.findFirst({ where:{tenantId,orderId:invoice.id,status:{not:'VOID'}} }),
    'Select an accepted service order without an invoice.');
  }
  check(!await tx.serviceAdvance.findFirst({where:{tenantId,refundReference:reference}}),'Reference reserved by a refund.');
  check(!await tx.payment.findFirst({ where: { tenantId, reference: { equals: reference, mode: 'insensitive' } } }),
    'This reference already belongs to a receipt.');
  const existing = await tx.serviceAdvance.findMany({ where: { tenantId, ...target, status: { notIn: ['CANCELLED','REFUNDED'] } } });
  check(existing.reduce((sum, row) => sum.plus(row.amount.toString()), amount).lte(draft ? balances(invoice).outstandingAmount : invoice.total.toString()),
    'Deposits exceed the invoice balance.');
  await verifyBeforeService(tx,invoice);
  const row = await tx.serviceAdvance.create({ data: { tenantId, ...target, currency, recordedBy: actor,
    reference, receivedAt, amount: amount.toFixed(precision(currency)) } });
  return audit(tx, outbox, row, actor);
}

export async function decideAdvance(tx: Tx, outbox: OutboxWriter, invoice: Source, actor: string, id: string,
  command: z.infer<typeof decisionInput>) {
  const { tenantId } = invoice;
  const target = scope(invoice);
  const {decision,reason} = command;
  const row = await tx.serviceAdvance.findFirst({ where: { tenantId, ...target, id } });
  if (!row) throw new NotFoundError('Deposit',id);
  const draft = !('invoiceNumber' in invoice) || invoice.status === 'DRAFT';
  if (decision === 'REFUND_PENDING') {
    const {refundReference} = command;
    const refundAt = new Date(command.refundAt);
    if (row.refundRecordedBy) {
      if (row.refundRecordedBy !== actor || row.refundReference !== refundReference || row.refundReason !== reason ||
          row.refundAt?.getTime() !== refundAt.getTime()) throw new ConflictError('Refund','Already recorded');
      return {advance:row,replayed:true};
    }
    check(draft && row.status === 'VERIFIED' && refundAt >= row.receivedAt && refundAt <= new Date(),
      'Only a verified unapplied deposit can be refunded. Check the bank timestamp.');
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${tenantId + ':advance:' + refundReference}, 0))`;
    check(!await tx.serviceAdvance.findFirst({where:{tenantId,OR:[{reference:refundReference},{refundReference}]}}) &&
      !await tx.payment.findFirst({where:{tenantId,reference:{equals:refundReference,mode:'insensitive'}}}),
      'This reference has already been used.');
    return audit(tx,outbox,await tx.serviceAdvance.update({where:{id,tenantId,...target,status:'VERIFIED'},
      data:{status:decision,refundAt,refundRecordedBy:actor,refundReason:reason,refundReference}}),actor);
  }
  if (decision === 'REFUNDED') {
    check(row.refundRecordedBy && row.refundRecordedBy !== actor,'Another reviewer must verify this refund.');
    if (row.status === decision) {
      if (row.refundVerifiedBy !== actor || row.refundVerification !== reason) throw new ConflictError('Refund','Already reviewed');
      return {advance:row,replayed:true};
    }
    check(draft && row.status === 'REFUND_PENDING','No refund awaiting verification.');
    return audit(tx,outbox,await tx.serviceAdvance.update({where:{id,tenantId,...target,status:'REFUND_PENDING'},
      data:{status:decision,refundVerifiedBy:actor,refundVerifiedAt:new Date(),refundVerification:reason}}),actor);
  }
  check(row.recordedBy !== actor, 'Another reviewer must check the bank evidence.');
  const cancel = decision === 'CANCELLED';
  if (cancel ? row.status === 'CANCELLED' : ['VERIFIED','APPLIED'].includes(row.status)) {
    if (cancel ? row.cancelledBy !== actor || row.cancellation !== reason : row.verifiedBy !== actor || row.verification !== reason)
      throw new ConflictError('Deposit','Already decided');
    return { advance: row, replayed: true };
  }
  check(draft && row.status === 'PENDING',
    'Only unapplied deposits on a draft can be changed.');
  if (!cancel) {
    check('invoiceNumber' in invoice || ['CONFIRMED','FULFILLING','FULFILLED','CLOSED'].includes(invoice.status),
      'Cannot verify a deposit on an inactive order. Reconcile the bank evidence first.');
    await verifyBeforeService(tx,invoice);
  }
  return audit(tx, outbox, await tx.serviceAdvance.update({ where: { id, tenantId, ...target, status: 'PENDING' },
    data: { status: decision, ...(cancel ? { cancelledBy: actor, cancellation: reason, cancelledAt: new Date() }
      : { verifiedBy: actor, verification: reason, verifiedAt: new Date() }) } }), actor);
}

export async function applyAdvances(tx: Tx, outbox: OutboxWriter, invoice: Invoice) {
  const { tenantId, id: invoiceId } = invoice;
  const rows = await tx.serviceAdvance.findMany({ where: { tenantId, invoiceId, status: { notIn:['CANCELLED','REFUNDED'] } }, orderBy: { id:'asc' } });
  let current = invoice;
  for (const row of rows) {
    check(row.status === 'VERIFIED' && row.verifiedBy && row.verifiedBy !== row.recordedBy,
      'Verify or cancel pending service deposits before issuing.');
    const result = await applyLockedReceipt(tx, outbox, current, { method: 'BANK_TRANSFER', currency: row.currency,
      reference: row.reference, gateway: 'SERVICE_ADVANCE', gatewayRef: 'advance:' + row.id,
      amount: row.amount.toString(), paidAt: row.receivedAt.toISOString() }, row.verifiedBy, row.id);
    current = result.updated;
    await audit(tx, outbox, await tx.serviceAdvance.update({ where: { id: row.id, tenantId, status:'VERIFIED' },
      data: { status:'APPLIED', paymentId: result.payment.id, appliedAt: new Date() } }), row.verifiedBy);
  }
  return current;
}
