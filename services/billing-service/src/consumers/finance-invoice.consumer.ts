/**
 * finance's invoice.created -> the billing invoice records which AR document
 * belongs to it.
 *
 * The two invoices are different documents: billing issues the Stripe-facing
 * subscription invoice, finance issues the AR document a customer receives, and
 * they have independent ids and independent per-tenant number sequences. Nothing
 * about them can be matched by value, so the link is explicit and this is where it
 * is written. Once it exists, payment.received can carry both ids and finance can
 * attach the money to the document it issued instead of guessing.
 *
 * Idempotent: the same event twice sets the same value. An event that names a
 * billing invoice this service does not have is logged and skipped, not thrown -
 * one unplaceable event must not stop the consumer.
 */
import { runInTenantScope } from '@nexus/service-utils';
import { NexusConsumer, TOPICS } from '@nexus/kafka';
import type { BillingPrisma } from '../prisma.js';

interface LoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface FinanceInvoiceCreatedEvent {
  tenantId: string;
  /** finance's own invoice id. */
  invoiceId?: string;
  /** the billing invoice this AR document was issued for. */
  billingInvoiceId?: string;
}

export async function handleFinanceInvoiceCreated(
  prisma: BillingPrisma,
  log: LoggerLike,
  event: FinanceInvoiceCreatedEvent
): Promise<'linked' | 'skipped-no-link' | 'unknown-invoice'> {
  const tenantId = event.tenantId;
  const financeInvoiceId = event.invoiceId;
  const billingInvoiceId = event.billingInvoiceId;
  if (!financeInvoiceId || !billingInvoiceId) {
    log.warn(
      { tenantId, financeInvoiceId, billingInvoiceId },
      'finance invoice.created carried no link to a billing invoice; nothing to record'
    );
    return 'skipped-no-link';
  }

  const updated = await prisma.invoice.updateMany({
    where: { tenantId, id: billingInvoiceId },
    data: { financeInvoiceId },
  });
  if (updated.count === 0) {
    log.warn(
      { tenantId, billingInvoiceId, financeInvoiceId },
      'finance issued an invoice for a billing invoice this service does not have'
    );
    return 'unknown-invoice';
  }
  return 'linked';
}

export async function startFinanceInvoiceConsumer(
  prisma: BillingPrisma,
  log: LoggerLike
): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('billing-service.finance-invoice');

  consumer.on('invoice.created', async (event) => {
    const payload = event.payload as Record<string, unknown>;
    const source = String(payload.source ?? '');
    // billing publishes invoice.created too; only finance's carries a link.
    if (!('billingInvoiceId' in payload) && source !== 'finance-service') return;
    // Scoped like every other consumer in this service: the write below is a
    // tenant-scoped update, and a handler that runs outside a tenant scope is the
    // one shape the tenant-binding gate refuses.
    const tenantId = event.tenantId;
    if (typeof tenantId !== 'string' || tenantId.length === 0) {
      log.warn({ eventType: event.type }, 'invoice.created arrived with no tenantId; refusing to handle it unscoped');
      return;
    }
    try {
      await runInTenantScope({ tenantId }, () =>
        handleFinanceInvoiceCreated(prisma, log, {
          tenantId,
          invoiceId: payload.invoiceId ? String(payload.invoiceId) : undefined,
          billingInvoiceId: payload.billingInvoiceId ? String(payload.billingInvoiceId) : undefined,
        })
      );
    } catch (err) {
      log.error({ err, tenantId: event.tenantId }, 'failed to record the finance invoice link');
    }
  });

  await consumer.subscribe([TOPICS.INVOICES]);
  await consumer.start();
  return consumer;
}
