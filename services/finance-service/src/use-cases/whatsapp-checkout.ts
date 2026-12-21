import { Decimal } from 'decimal.js';
import { providerEnabled } from '../lib/external-providers.js';
import { checkBillingCurrency } from '../lib/settlement-engine.js';
import { submitInvoice } from './clearance.js';
import { callInternalService, NexusError } from '@nexus/service-utils';
import type { Invoice, Quote, Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { getRegionalPaymentGateway } from '../lib/payment-gateways/index.js';
import type { CheckoutReceipt } from './whatsapp-commerce.js';

type LedgerKey = { tenantId: string; id: string };
type Claim = (from: string, to: string) => Promise<void>;
const amount = (value: unknown) => new Decimal(String(value ?? 0));
export async function clearForCheckout(
  prisma: FinancePrisma, where: LedgerKey, receipt: CheckoutReceipt, invoice: Invoice, quote: Quote, claim: Claim,
) {
  const { tenantId } = where;
  const { data: customer } = await callInternalService<{ data: { id: string; name: string; taxId?: string; vatNumber?: string } }>({
    service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
    tenantId, path: '/api/v1/internal/accounts/' + encodeURIComponent(invoice.accountId),
  });
  if (customer?.id !== invoice.accountId || !customer.name) {
    throw new NexusError('BUYER_MISMATCH', 'Confirm the legal buyer before issuing this invoice.', 422);
  }
  const buyerTaxId = quote.buyerTaxReg || customer.vatNumber || customer.taxId || undefined;
  let claimed = false;
  let submitted = false;
  let providerResult: { status: string; documentUuid?: string | null } | undefined;
  try {
    await submitInvoice(prisma, invoice, {
      tenantId, legalEntityId: receipt.legalEntityId, invoiceType: 'STANDARD',
      buyer: { name: customer.name, trn: buyerTaxId }, documentUuid: receipt.documentUuid,
      correlationId: receipt.evidence.messageId,
      checkout: {
        async claim() { await claim('INVOICED', 'CLEARING'); claimed = true; },
        submitting() { submitted = true; },
        received(result) {
          providerResult = { status: result.status, documentUuid: result.documentUuid };
          if (result.simulated || result.status === 'NOT_COMPLIANT' || result.status === 'SKIPPED') submitted = false;
        },
        async commit(tx, clearanceId) {
          receipt.clearanceId = clearanceId;
          await tx.cpqTransitionLedger.update({ where, data: { status: 'CLEARED', result: receipt } });
        },
      },
    });
  } catch (error) {
    if (!claimed) throw error;
    if (error instanceof Error && error.message.includes('credentials not configured')) submitted = false;
    await prisma.cpqTransitionLedger.updateMany({ where: { ...where, status: 'CLEARING' },
      data: { status: submitted ? 'CLEARANCE_REVIEW' : 'INVOICED',
        ...(submitted && providerResult ? { error: providerResult } : {}) } });
    throw error;
  }
}

export async function checkoutLink(
  prisma: FinancePrisma, where: LedgerKey, receipt: CheckoutReceipt, invoice: Invoice, claim: Claim,
) {
  const { tenantId } = where;
  checkBillingCurrency(invoice.currency);
  if (!providerEnabled(receipt.provider)) throw new NexusError('PROVIDER_DISABLED', 'Checkout provider is disabled.', 503);
  const other = invoice as Invoice & { withholdingAmount?: unknown; pendingChequeAmount?: unknown };
  const due = amount(invoice.total).minus(amount(invoice.creditedAmount)).minus(amount(invoice.paidAmount)).minus(amount(other.withholdingAmount))
    .minus(amount(other.pendingChequeAmount));
  if (!due.gt(0)) throw new NexusError('NO_BALANCE', 'Invoice has no balance to pay.', 422);
  const provider = getRegionalPaymentGateway(receipt.provider);
  await claim('CLEARED', 'LINKING');
  let uncertain = true;
  try {
    const link = await provider.createPaymentLink({
      tenantId, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, amount: due,
      currency: invoice.currency, description: 'Invoice ' + invoice.invoiceNumber, customerPhone: receipt.evidence.senderE164,
      callbackUrl: process.env.FINANCE_PUBLIC_URL
        ? process.env.FINANCE_PUBLIC_URL.replace(/\/$/, '') + '/api/v1/webhooks/' + receipt.provider.toLowerCase() : undefined,
    });
    if (link.simulated) uncertain = false;
    if (link.simulated || link.status !== 'INITIATED' || !link.externalId || !link.paymentUrl.startsWith('https://') ||
        link.provider !== receipt.provider || link.currency !== invoice.currency || !amount(link.amount).eq(due)) {
      throw new NexusError('PAYMENT_LINK_UNVERIFIED', 'No live payment link was confirmed.', 422);
    }
    await prisma.$transaction(async tx => {
      const fields = invoice.customFields as Record<string, Prisma.InputJsonValue> | null;
      const existing = Array.isArray(fields?.paymentLinks) ? fields.paymentLinks : [];
      await tx.invoice.update({ where: { id: invoice.id, tenantId, updatedAt: invoice.updatedAt, status: { in: ['SENT', 'PARTIAL', 'OVERDUE'] } }, data: {
        customFields: { ...fields, latestPaymentUrl: link.paymentUrl,
          paymentLinks: [{ ...link, createdAt: new Date().toISOString() }, ...existing].slice(0, 20) },
      } });
      receipt.paymentUrl = link.paymentUrl;
      await tx.cpqTransitionLedger.update({ where, data: { status: 'COMPLETED', result: receipt } });
    });
  } catch (error) {
    // A timeout can mean the gateway created a charge but lost its response.
    // Quarantine that case rather than issuing a second customer charge.
    if (error instanceof Error && error.message.includes('SECRET_KEY is not configured')) uncertain = false;
    await prisma.cpqTransitionLedger.updateMany({ where: { ...where, status: 'LINKING' },
      data: { status: uncertain ? 'PAYMENT_REVIEW' : 'CLEARED' } });
    throw error;
  }
}
