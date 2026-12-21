import { checkDocumentCurrency, precision } from '../lib/settlement-engine.js';
/**
 * payment.received -> a Payment in finance, attached to the invoice it paid.
 *
 * The ordering this has to survive: a Stripe subscription invoice is created by
 * Stripe on Stripe's schedule, so the charge can arrive before finance has issued
 * the AR invoice it belongs to. Sequencing cannot fix that, and holding money
 * events is a different design. So the payment is recorded against the key we
 * always have - the gateway's own reference - and attached when the invoice
 * exists. A payment with no invoice yet is unapplied cash: a recorded fact, not a
 * queue for a human.
 *
 * Idempotency, and why it is a database index rather than a hope: the same event
 * delivered twice must record one Payment and publish one invoice.paid. The
 * partial unique on (tenantId, gatewayRef) holds while the payment is unapplied,
 * and the existing (tenantId, invoiceId, reference) backstop holds once it is
 * attached. The handler reads before it writes, but the indexes are what make a
 * race between two replicas safe.
 */
import { Decimal } from 'decimal.js';
import { BusinessRuleError } from '@nexus/service-utils';
import { balances } from '../services/withholding.service.js';
import { lockInvoice } from '../services/receipt-ledger.js';
import { NexusConsumer, TOPICS } from '@nexus/kafka';
import type { NexusProducer } from '@nexus/kafka';
import { OutboxWriter } from '@nexus/outbox';
import type { FinancePrisma } from '../prisma.js';
import { withEventTenant } from './tenant-binding.js';

interface LoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface PaymentReceivedEvent {
  tenantId: string;
  /** billing-service's invoice id. */
  invoiceId?: string;
  /** finance's invoice id, when billing already knows it. */
  financeInvoiceId?: string;
  amount?: number | string;
  currency?: string;
  /** The manual/API payment path's id. */
  paymentId?: string;
  provider?: string;
  method?: string;
  paidAt?: string;
  /** The Stripe path's invoice id - the reference we key on when it exists. */
  stripeInvoiceId?: string;
}

export type PaymentReceivedOutcome =
  | 'recorded-unapplied'
  | 'recorded-and-attached'
  | 'attached-existing'
  | 'duplicate'
  | 'skipped-no-reference';

/**
 * The key a payment is recorded against. The Stripe invoice id when the money came
 * through Stripe, otherwise the payment id from the manual path. Both are stable
 * across redeliveries; the event's own id is not, because a retry is a new event.
 */
export function gatewayReference(event: PaymentReceivedEvent): string {
  const ref = event.stripeInvoiceId ?? event.paymentId;
  return typeof ref === 'string' ? ref.trim() : '';
}

export async function handlePaymentReceived(
  prisma: FinancePrisma,
  log: LoggerLike,
  event: PaymentReceivedEvent
): Promise<PaymentReceivedOutcome> {
  const tenantId = event.tenantId;
  const gatewayRef = gatewayReference(event);
  if (!gatewayRef) {
    log.warn({ tenantId }, 'payment.received carried no gateway reference; not recording money without a key');
    return 'skipped-no-reference';
  }

  checkDocumentCurrency(event.currency ?? 'USD');
  const amount = new Decimal(event.amount ?? 0);
  if (!amount.isFinite() || amount.lte(0) || amount.dp() > precision(event.currency)) throw new BusinessRuleError('Invalid received payment amount');
  function verifyReplay(prior: { amount: { toString(): string }; currency: string; invoiceId: string | null }) {
    if (!amount.eq(prior.amount.toString()) || (event.currency && event.currency !== prior.currency) ||
        (prior.invoiceId && event.financeInvoiceId && event.financeInvoiceId !== prior.invoiceId)) {
      throw new BusinessRuleError('Receipt reference conflicts with a prior posting');
    }
  }
  const existing = await prisma.payment.findFirst({
    where: { tenantId, gatewayRef },
    select: { id: true, invoiceId: true, currency: true, amount: true },
  });
  if (existing) verifyReplay(existing);
  // Already attached: a redelivery must not attach again or move the invoice's
  // status backwards. This is the third-delivery case, and it is a no-op on purpose.
  if (existing?.invoiceId) return 'duplicate';

  const erp = !event.stripeInvoiceId && (event.provider === 'odoo' || event.provider === 'daftra') ? event.provider : null;
  const gateway = erp ?? (event.stripeInvoiceId ? 'stripe' : 'manual');
  const paidAt = erp ? new Date(event.paidAt ?? '') : new Date();
  if (erp && (!Number.isFinite(paidAt.getTime()) || !event.financeInvoiceId ||
      (event.method !== 'CHEQUE' && event.method !== 'BANK_TRANSFER'))) {
    throw new BusinessRuleError('Invalid ERP settlement details');
  }
  const method = erp ? (event.method === 'CHEQUE' ? 'CHECK' : 'BANK_TRANSFER') : 'CREDIT_CARD';
  const invoice = await resolveInvoice(prisma, tenantId, event);
  if (!invoice && !existing) {
    await prisma.payment.create({
      data: {
        tenantId,
        invoiceId: null,
        amount: String(event.amount ?? 0),
        currency: event.currency ?? 'USD',
        method,
        status: 'PENDING',
        reference: gatewayRef,
        gateway,
        gatewayRef,
      },
    });
    log.info({ tenantId, gatewayRef }, 'payment.received recorded as unapplied cash; no invoice to attach yet');
    return 'recorded-unapplied';
  }

  if (!invoice) return 'duplicate';

  const outbox = new OutboxWriter(prisma as never);
  return prisma.$transaction(async (tx) => {
    const locked = await lockInvoice(tx, tenantId, invoice.id);
    const current = await tx.payment.findFirst({ where: { tenantId, gatewayRef } });
    if (current) verifyReplay(current);
    if (current?.invoiceId) return 'duplicate';
    if (current && (!current.amount.eq(amount.toString()) || current.currency !== locked.currency)) {
      throw new BusinessRuleError('Payment differs from the unapplied receipt');
    }
    checkDocumentCurrency(locked.currency);
    if (!['SENT', 'OVERDUE', 'PARTIAL', 'UNCOLLECTIBLE'].includes(locked.status)) {
      throw new BusinessRuleError('Payment requires an issued invoice with an open balance.');
    }
    const totals = balances(locked);
    if ((event.currency && event.currency !== locked.currency) || amount.gt(totals.outstandingAmount)) {
      throw new BusinessRuleError('Received payment does not match the invoice currency or outstanding balance');
    }
    if (current) {
      await tx.payment.update({
        where: { tenantId, id: current.id },
        data: {
          invoiceId: invoice.id,
          status: 'COMPLETED',
          paidAt,
          reference: gatewayRef,
        },
      });
    } else {
      await tx.payment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: String(event.amount ?? 0),
          currency: event.currency ?? invoice.currency,
          method,
          status: 'COMPLETED',
          reference: gatewayRef,
          gateway,
          gatewayRef,
          paidAt,
        },
      });
    }

    // How much of the invoice is paid is the SUM of the payments attached to it, not
    // this one. A part payment leaves the invoice PARTIAL with the rest outstanding;
    // only a payment that completes it makes it PAID. Reading the sum rather than
    // the amount on this event is what makes the third payment behave: a 40 then a
    // 60 on a 100 invoice is PAID, and a 40 then a 30 is still PARTIAL with 30 out.
    const attached = await tx.payment.aggregate({
      where: { tenantId, invoiceId: invoice.id, status: 'COMPLETED', currency: locked.currency },
      _sum: { amount: true },
    });
    const paid = new Decimal(attached._sum.amount?.toString() ?? 0);
    const total = new Decimal(totals.netPayableAmount);
    if (paid.plus(totals.pendingChequeAmount).gt(total)) throw new BusinessRuleError('Payment exceeds the net balance');
    const settled = paid.eq(total);

    // The transition and the event that announces it commit together, the same way
    // the mark-paid path does it. Only the transition to PAID publishes: a PARTIAL
    // invoice has no invoice.paid, and an invoice already PAID does not announce
    // itself again.
    if (settled && invoice.status !== 'PAID') {
      await tx.invoice.update({
        where: { tenantId, id: invoice.id },
        data: { status: 'PAID', paidAt, paidAmount: String(paid.toFixed(precision(locked.currency))) },
      });
      await outbox.schedule(tx as never, {
        topic: TOPICS.PAYMENTS,
        tenantId,
        aggregateId: invoice.id,
        correlationId: `invoice.paid:${invoice.id}`,
        headers: { eventType: 'invoice.paid', source: 'finance-service', tenantId },
        payload: {
          invoiceId: invoice.id,
          accountId: invoice.accountId,
          amount: total.toNumber(),
          markedPaid: true,
          paidAt: paidAt.toISOString(),
          gatewayRef,
        },
      });
    } else if (!settled) {
      // PARTIAL, and paidAmount carries what is actually in: the difference between
      // it and total is the amount outstanding, which is the number a finance person
      // needs and the one this used to overwrite with a full PAID.
      await tx.invoice.update({
        where: { tenantId, id: invoice.id },
        data: { status: 'PARTIAL', paidAmount: String(paid.toFixed(precision(locked.currency))) },
      });
    }

    return current ? 'attached-existing' : 'recorded-and-attached';
  });
}

async function resolveInvoice(
  prisma: FinancePrisma,
  tenantId: string,
  event: PaymentReceivedEvent
): Promise<{ id: string; accountId: string; currency: string; total: { toFixed(d: number): string }; status: string } | null> {
  if (event.financeInvoiceId) {
    const byId = await prisma.invoice.findFirst({
      where: { id: event.financeInvoiceId, tenantId },
      select: { id: true, accountId: true, currency: true, total: true, status: true },
    });
    if (byId) return byId as never;
  }
  if (event.invoiceId) {
    const byExternal = await prisma.invoice.findFirst({
      where: { tenantId, externalInvoiceId: event.invoiceId },
      select: { id: true, accountId: true, currency: true, total: true, status: true },
    });
    if (byExternal) return byExternal as never;
  }
  return null;
}

export async function startPaymentReceivedConsumer(
  prisma: FinancePrisma,
  log: LoggerLike,
  producer: NexusProducer
): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('finance-service.payment-received');

  consumer.on('payment.received', async (event) =>
    withEventTenant(event.tenantId, 'payment.received', log, async () => {
      await handlePaymentReceived(prisma, log, {
        ...(event.payload as unknown as PaymentReceivedEvent),
        tenantId: event.tenantId,
      });
    })
  );

  // Subscribe and start, like every other consumer in this service. Without the
  // subscribe the handler is registered on an instance that never receives an
  // event, which the event-contract check caught as an unreachable handler - and it
  // was right: a consumer that does not subscribe consumes nothing.
  await consumer.subscribe([TOPICS.PAYMENTS]);
  await consumer.start();
  void producer;
  return consumer;
}
