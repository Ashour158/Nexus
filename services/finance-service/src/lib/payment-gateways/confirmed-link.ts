import { NexusError } from '@nexus/service-utils';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../../../../../node_modules/.prisma/finance-client/index.js';
import { toMinorUnits, type PaymentLinkResult, type RegionalPaymentProvider } from './types.js';

export function requireConfirmedLink(link: PaymentLinkResult, provider: RegionalPaymentProvider, currency: string, due: Decimal) {
  let secure = false;
  try {
    const url = new URL(link.paymentUrl);
    secure = url.protocol === 'https:' && !url.username && !url.password;
  } catch { /* Incomplete gateway response */ }
  if (!secure || link.simulated !== false || link.status !== 'INITIATED' || !link.externalId?.trim() ||
    link.provider !== provider || link.currency !== currency || !due.eq(link.amount) ||
    !Number.isSafeInteger(link.amountMinor) || link.amountMinor !== toMinorUnits(due, currency)) {
    throw new NexusError('PAYMENT_LINK_UNVERIFIED', 'No live payment link was confirmed. Reconcile before retrying.', 422);
  }
}

// Tap signs the charge ID and amount, but the invoice and tenant metadata
// require an independent binding which cannot come from editable custom fields.
export async function bindTapCharge(tx: Prisma.TransactionClient, tenantId: string, invoiceId: string, link: PaymentLinkResult) {
  if (link.provider !== 'TAP') return;
  await tx.cpqTransitionLedger.create({ data: {
    tenantId, entity: 'PAYMENT_CHARGE', entityId: link.externalId, action: 'BIND',
    idempotencyKey: link.provider, source: link.provider, status: 'COMPLETED',
    result: { invoiceId, currency: link.currency, amountMinor: link.amountMinor },
  } });
}
