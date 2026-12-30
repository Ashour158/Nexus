import type Stripe from 'stripe';
import { TOPICS } from '@nexus/kafka';
import type { BillingPrisma, BillingTransaction } from '../prisma.js';
import { billingCurrencies, computeInvoiceBalance, toDecimal } from './billing-math.js';
import { lockInvoice, openInvoiceStatuses, reconcileDunning } from './settlement.js';

type ProviderReceipt = Pick<Stripe.Invoice, 'id' | 'payment_intent' | 'amount_paid' | 'currency' | 'status'>;

// A dunning response and the signed callback can arrive in either order.
// The locked invoice, receipt and outbox are the common idempotency boundary.
export async function recordStripeSettlement(prisma: BillingPrisma, tenantId: string, invoiceId: string,
  paid: ProviderReceipt, now: Date) {
  return prisma.$transaction(async tx => {
    await lockInvoice(tx, tenantId, invoiceId);
    return settleLockedStripeInvoice(tx, tenantId, invoiceId, paid, now);
  });
}

export async function settleLockedStripeInvoice(tx: BillingTransaction, tenantId: string, invoiceId: string,
  paid: ProviderReceipt, now: Date) {
  const currency = paid.currency?.toUpperCase();
  const stripePaymentIntentId = typeof paid.payment_intent === 'string' ? paid.payment_intent : paid.payment_intent?.id;
  if (!paid.id || !stripePaymentIntentId || paid.status !== 'paid' || !Number.isSafeInteger(paid.amount_paid) ||
      paid.amount_paid <= 0 || !(billingCurrencies as readonly string[]).includes(currency)) {
    throw new Error('Incomplete or unsupported provider receipt');
  }
  const amount = toDecimal(paid.amount_paid).div(100);
  const invoice = await tx.invoice.findFirst({
    where: { id: invoiceId, tenantId, deletedAt: null, stripeInvoiceId: paid.id },
    include: { payments: true, creditNotes: true },
  });
  if (!invoice || currency !== invoice.currency) throw new Error('Provider invoice or currency mismatch');
  const prior = invoice.payments.find(p => p.stripePaymentIntentId === stripePaymentIntentId &&
    ['COMPLETED', 'REFUNDED', 'REVERSED'].includes(p.status));
  if (prior) {
    if (prior.currency !== currency || !amount.eq(prior.amount.toString())) throw new Error('Conflicting receipt replay');
    // A late success event cannot undo a later reversal.
    return prior;
  }
  if (!openInvoiceStatuses.includes(invoice.status) ||
      !amount.eq(computeInvoiceBalance(invoice).outstanding)) throw new Error('Provider amount differs from open AR');
  const receipt = await tx.payment.create({ data: {
    tenantId, invoiceId, stripePaymentIntentId, amount: amount.toFixed(2), currency,
    method: 'STRIPE', status: 'COMPLETED', completedAt: now, metadata: { stripeInvoiceId: paid.id },
  } });
  await tx.invoice.update({ where: { tenantId, id: invoiceId }, data: { status: 'PAID', paidAt: now } });
  const eventType = 'payment.received';
  await tx.outboxMessage.create({ data: {
    tenantId, topic: TOPICS.PAYMENTS, aggregateId: receipt.id, key: invoiceId, eventType: 'payment.received',
    headers: { eventType, source: 'billing-service', tenantId },
    payload: { tenantId, invoiceId, financeInvoiceId: invoice.financeInvoiceId, paymentId: receipt.id,
      amount: amount.toNumber(), currency, stripeInvoiceId: paid.id, stripePaymentIntentId },
  } });
  await reconcileDunning(tx, tenantId, invoice.subscriptionId, now);
  return receipt;
}
