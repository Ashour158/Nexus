import { Money as Decimal, storable, precision, checkDocumentCurrency } from '../lib/settlement-engine.js';
import { TOPICS } from '@nexus/kafka';
import { BusinessRuleError, ConflictError, NotFoundError } from '@nexus/service-utils';
import type { OutboxWriter } from '@nexus/outbox';
import type { RecordPaymentInput } from '@nexus/validation';
import { Prisma, type Invoice } from '../../../../node_modules/.prisma/finance-client/index.js';
import { assertTransition } from '../lib/revenue-state.js';
import { balances } from './withholding.service.js';

export async function lockInvoice(tx: Prisma.TransactionClient, tenantId: string, id: string) {
  await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
  const invoice = await tx.invoice.findFirst({ where: { tenantId, id } });
  if (!invoice) throw new NotFoundError('Invoice', id);
  return invoice;
}

type Receipt = Omit<RecordPaymentInput, 'amount'> & { amount: string | number };

// The caller must lock the invoice before checking the instrument or receipt.
// A proof decision, a cheque clearance and the ordinary payment command all
// share this one reconciliation path and one transaction-bound outbox.
export async function applyLockedReceipt(
  tx: Prisma.TransactionClient, outbox: OutboxWriter, invoice: Invoice, input?: Receipt, actor?: string, advanceId?: string,
) {
  const { tenantId, id: invoiceId } = invoice;
  checkDocumentCurrency(invoice.currency);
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
  // A service bank reference belongs to one receipt in the whole tenant, even
  // when an operator changes the invoice, account, currency or reference case.
  // Serialize with recordAdvance before looking up the winner. Never accept an
  // allocation claim solely from gateway fields supplied by a payment caller.
  if (!advanceId && input?.gateway === 'SERVICE_ADVANCE') {
    throw new BusinessRuleError('Service deposits must be applied on invoice issue.');
  }
  if (reference && !advanceId) {
    const normalized = reference.toUpperCase();
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${tenantId + ':advance:' + normalized}, 0))`;
    if (await tx.serviceAdvance.findFirst({ where: { tenantId, OR: [{ reference: normalized }, { refundReference: normalized }], status: { not: 'CANCELLED' } },
      select: { id:true } })) throw new ConflictError('Payment', 'Bank reference already reserved by a service deposit');
  }
  if (invoice.status === 'VOID') throw new BusinessRuleError('Cannot record payment on a voided invoice');
  if (invoice.status === 'PAID') throw new ConflictError('Invoice', 'already paid');
  // Check new captures under the invoice lock. Manual receipts can recover written-off debt.
  if (input?.gateway === 'PUBLIC_API' && !['SENT', 'OVERDUE', 'PARTIAL'].includes(invoice.status)) {
    throw new BusinessRuleError('Public payment capture requires a sent, overdue or partially paid invoice.');
  }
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
  const amounts = balances(invoice);
  const remaining = new Decimal(amounts.outstandingAmount);
  if (!input && new Decimal(amounts.pendingChequeAmount).gt(0)) {
    throw new BusinessRuleError('Resolve deposited cheques before marking this invoice paid.');
  }
  const amount = input ? new Decimal(input.amount) : remaining;
  if (!amount.isFinite() || amount.lte(0) || amount.decimalPlaces() > precision(invoice.currency)) {
    throw new BusinessRuleError('Enter a positive payment with the currency’s allowed decimal places.');
  }
  if (amount.gt(remaining)) throw new BusinessRuleError('Payment exceeds the outstanding balance.');
  const paidAt = input?.paidAt ? new Date(input.paidAt) : new Date();
  const payment = await tx.payment.create({
    data: {
      tenantId, invoiceId, amount: new Prisma.Decimal(storable(amount, invoice.currency)), currency: invoice.currency,
      method: input?.method ?? 'OTHER', status: 'COMPLETED', reference,
      gateway: input?.gateway ?? null, gatewayRef, paidAt,
      notes: input ? input.notes ?? null : 'Marked paid manually' + (actor ? ' by ' + actor : ''),
    },
  });
  const settled = paid.plus(amount).eq(amounts.netPayableAmount);
  const updated = await tx.invoice.update({
    where: { id: invoiceId, tenantId },
    data: {
      status: settled ? 'PAID' : 'PARTIAL',
      paidAmount: new Prisma.Decimal(paid.plus(amount).toFixed(precision(invoice.currency))),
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
        amount: new Decimal(amounts.netPayableAmount).toNumber(), ...(!input && { markedPaid: true }),
      },
    });
  }
  return { payment, updated };
}
