import { TOPICS } from '@nexus/kafka';
import type { BillingTransaction } from '../prisma.js';
import { computeInvoiceBalance, toDecimal } from './billing-math.js';

export const openInvoiceStatuses = ['OPEN', 'PAST_DUE', 'PARTIAL', 'SENT', 'OVERDUE'];

// Every settlement writer and dunning worker takes the subscription lock first.
// Re-read balances after acquiring it, even if the initial scan found a match.
export async function lockInvoice(tx: BillingTransaction, tenantId: string, invoiceId: string) {
  await tx.$queryRaw`SELECT s.id FROM "Subscription" s JOIN "Invoice" i
    ON s.id = i."subscriptionId" AND s."tenantId" = i."tenantId"
    WHERE i."tenantId" = ${tenantId} AND i.id = ${invoiceId} FOR UPDATE OF s`;
  await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "tenantId" = ${tenantId} AND id = ${invoiceId} FOR UPDATE`;
}

export async function lockSubscription(tx: BillingTransaction, tenantId: string, id: string) {
  await tx.$queryRaw`SELECT id FROM "Subscription" WHERE "tenantId" = ${tenantId} AND id = ${id} FOR UPDATE`;
  return tx.subscription.findFirst({ where: { id, tenantId, deletedAt: null } });
}

// A refund or voided credit can leave a stale PAID flag. Require evidence
// before reopening it, since imported paid invoices may have no local ledger.
export function overdueWhere(tenantId: string, now: Date) {
  return {
    tenantId, deletedAt: null,
    AND: [
      { OR: [
        { dueDate: { lt: now } },
        { dueDate: null, status: { in: ['PAST_DUE', 'OVERDUE'] } },
      ] },
      { OR: [
        { status: { in: openInvoiceStatuses } },
        { status: 'PAID', payments: { some: { tenantId, status: { in: ['REFUNDED', 'REVERSED'] } } } },
        { status: 'PAID', creditNotes: { some: { tenantId, status: 'VOID' } } },
      ] },
    ],
  };
}

export async function collectibleInvoices(tx: BillingTransaction, tenantId: string, subscriptionId: string, now: Date) {
  const invoices = await tx.invoice.findMany({
    where: { ...overdueWhere(tenantId, now), subscriptionId },
    include: { payments: { where: { tenantId } }, creditNotes: { where: { tenantId } } },
    orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
  });
  const due = [];
  for (const invoice of invoices) {
    const balance = computeInvoiceBalance(invoice);
    if (toDecimal(balance.outstanding).lte(0)) continue;
    if (invoice.status === 'PAID') {
      await tx.invoice.update({
        where: { tenantId, id: invoice.id, status: 'PAID' },
        data: { status: 'PAST_DUE', paidAt: null },
      });
    }
    due.push({ invoice, balance });
  }
  return due;
}

// Caller holds the subscription lock. A receipt may win the race with expiry,
// or follow it immediately. Restore only a dunning expiry within the same term.
// Explicit cancellation, other expirations and ended terms remain final.
export async function reconcileDunning(tx: BillingTransaction, tenantId: string, subscriptionId: string | null, now: Date) {
  if (!subscriptionId) return null;
  const sub = await tx.subscription.findFirst({ where: { tenantId, id: subscriptionId, deletedAt: null } });
  if (!sub) return null;
  const restoreExpired = sub.status === 'EXPIRED' && sub.dunningExpiredAt && sub.currentPeriodEnd > now;
  if (sub.status !== 'PAST_DUE' && !restoreExpired) return null;
  const due = await collectibleInvoices(tx, tenantId, subscriptionId, now);
  if (due.length) return sub.status === 'PAST_DUE' ? { sub, due } : null;

  const status = sub.preDunningStatus === 'TRIALING' || (!sub.preDunningStatus && sub.trialEnd && sub.trialEnd > now)
    ? 'TRIALING' : 'ACTIVE';
  await tx.subscription.update({
    where: { tenantId, id: subscriptionId, status: sub.status },
    data: { status, preDunningStatus: null, dunningExpiredAt: null, cancelledAt: null,
      pastDueSince: null, dunningAttempts: 0, lastDunningAt: null },
  });
  await tx.outboxMessage.create({ data: {
    tenantId, topic: TOPICS.PAYMENTS, key: subscriptionId, aggregateId: subscriptionId,
    eventType: 'subscription.dunning',
    headers: { tenantId, eventType: 'subscription.dunning', source: 'billing-service' },
    payload: { tenantId, subscriptionId, phase: 'settlement', outcome: 'recovered', attempts: sub.dunningAttempts },
  } });
  return null;
}
