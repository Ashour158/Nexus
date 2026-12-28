import { z } from 'zod';
import { ConflictError, NotFoundError } from '@nexus/service-utils';
import { TOPICS } from '@nexus/kafka';
import type { OutboxWriter } from '@nexus/outbox';
import type { Invoice, Prisma, ServiceAdvance } from '../../../../node_modules/.prisma/finance-client/index.js';
import { check, Money, precision } from '../lib/settlement-engine.js';
import { balances } from './withholding.service.js';
import { applyLockedReceipt } from './receipt-ledger.js';

export const advanceInput = z.object({
  reference: z.string().trim().regex(/^[A-Za-z0-9._-]{4,64}$/).transform(s => s.toUpperCase()),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount: z.string().regex(/^\d{1,13}(\.\d{1,3})?$/),
  receivedAt: z.string().datetime({ offset: true }),
}).strict();
export const decisionInput = z.object({
  decision: z.enum(['VERIFIED','CANCELLED']), reason: z.string().trim().min(3).max(300),
}).strict();

type Tx = Prisma.TransactionClient;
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
    topic: TOPICS.INVOICES, tenantId, aggregateId: invoiceId, correlationId: eventType + ':' + id,
    headers: { eventType, source: 'finance-service', tenantId },
    payload: { invoiceId, advanceId: id, actorId, paymentId, amount: amount.toFixed(precision(currency)), currency },
  });
  return { advance: row, replayed: false };
}

// All entry points run inside the same tenant-scoped invoice lock as payment and issue.
export async function recordAdvance(tx: Tx, outbox: OutboxWriter, invoice: Invoice, actor: string,
  input: z.infer<typeof advanceInput>) {
  const { tenantId, id: invoiceId, currency } = invoice;
  const receivedAt = new Date(input.receivedAt);
  const amount = new Money(input.amount);
  check(currency === input.currency && amount.gt(0) && amount.dp() <= precision(currency) && receivedAt <= new Date(),
    'Check the deposit currency, amount and receipt date.');
  const { reference } = input;
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${tenantId + ':advance:' + reference}, 0))`;
  const previous = await tx.serviceAdvance.findFirst({ where: { tenantId, reference } });
  if (previous) {
    if (previous.invoiceId !== invoiceId || previous.recordedBy !== actor || !previous.amount.eq(input.amount) ||
        previous.receivedAt.getTime() !== receivedAt.getTime()) throw new ConflictError('Deposit','Bank reference already used');
    return { advance: previous, replayed: true };
  }
  check(invoice.status === 'DRAFT' && await serviceInvoice(tx, invoice), 'Choose an approved draft service invoice.');
  check(!await tx.payment.findFirst({ where: { tenantId, reference: { equals: reference, mode: 'insensitive' } } }),
    'This reference already belongs to a receipt.');
  const existing = await tx.serviceAdvance.findMany({ where: { tenantId, invoiceId, status: { not: 'CANCELLED' } } });
  check(existing.reduce((sum, row) => sum.plus(row.amount.toString()), amount).lte(balances(invoice).outstandingAmount),
    'Deposits exceed the invoice balance.');
  const row = await tx.serviceAdvance.create({ data: { tenantId, invoiceId, currency, recordedBy: actor,
    reference, receivedAt, amount: amount.toFixed(precision(currency)) } });
  return audit(tx, outbox, row, actor);
}

export async function decideAdvance(tx: Tx, outbox: OutboxWriter, invoice: Invoice, actor: string, id: string,
  { decision, reason }: z.infer<typeof decisionInput>) {
  const { tenantId, id: invoiceId } = invoice;
  const row = await tx.serviceAdvance.findFirst({ where: { tenantId, invoiceId, id } });
  if (!row) throw new NotFoundError('Deposit',id);
  check(row.recordedBy !== actor, 'Another reviewer must check the bank evidence.');
  const cancel = decision === 'CANCELLED';
  if (cancel ? row.status === 'CANCELLED' : ['VERIFIED','APPLIED'].includes(row.status)) {
    if (cancel ? row.cancelledBy !== actor || row.cancellation !== reason : row.verifiedBy !== actor || row.verification !== reason)
      throw new ConflictError('Deposit','Already decided');
    return { advance: row, replayed: true };
  }
  check(invoice.status === 'DRAFT' && (row.status === 'PENDING' || (cancel && row.status === 'VERIFIED')),
    'Only unapplied deposits on a draft can be changed.');
  return audit(tx, outbox, await tx.serviceAdvance.update({ where: { id, tenantId, invoiceId },
    data: { status: decision, ...(cancel ? { cancelledBy: actor, cancellation: reason, cancelledAt: new Date() }
      : { verifiedBy: actor, verification: reason, verifiedAt: new Date() }) } }), actor);
}

export async function applyAdvances(tx: Tx, outbox: OutboxWriter, invoice: Invoice) {
  const { tenantId, id: invoiceId } = invoice;
  const rows = await tx.serviceAdvance.findMany({ where: { tenantId, invoiceId, status: { not:'CANCELLED' } }, orderBy: { id:'asc' } });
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
