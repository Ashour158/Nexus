import { Decimal } from 'decimal.js';
import { TOPICS } from '@nexus/kafka';
import { callInternalService, NexusError, usageGuard } from '@nexus/service-utils';
import type { Invoice, Quote, Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { allocateLegalEntitySequence } from '../lib/document-sequence.js';
import { getRegionalPaymentGateway } from '../lib/payment-gateways/index.js';
import { getTaxComplianceAdapter, type CanonicalTaxInvoice } from '../lib/tax-compliance/index.js';
import type { CheckoutReceipt } from './whatsapp-commerce.js';

type LedgerKey = { tenantId: string; id: string };
type Claim = (from: string, to: string) => Promise<void>;
const amount = (value: unknown) => new Decimal(String(value ?? 0));
function lines(items: unknown) {
  if (!Array.isArray(items) || !items.length) throw new NexusError('INVOICE_LINES_REQUIRED', 'Invoice needs line items.', 422);
  return items.map(row => {
    const quantity = amount(row.quantity ?? row.qty ?? 1);
    const unitPrice = amount(row.unitPrice);
    const discount = amount(row.discountAmount).mul(row.listPrice == null ? 1 : quantity);
    const vatAmount = amount(row.vatAmount ?? row.taxAmount);
    const taxRate = amount(row.taxPercent ?? row.vatRate);
    const net = amount(row.lineTotal ?? row.total ?? quantity.mul(unitPrice).minus(discount));
    return {
      description: String(row.description ?? row.productName ?? 'Line item'), sku: row.sku, itemCode: row.itemCode,
      itemCodeType: row.itemCodeType, unitCode: row.unitCode, quantity, unitPrice, discount, vatAmount, net,
      listPrice: amount(row.listPrice ?? row.unitPrice),
      taxRate: row.taxPercent == null && taxRate.lte(1) ? taxRate.mul(100) : taxRate,
    };
  });
}

export async function clearForCheckout(
  prisma: FinancePrisma, where: LedgerKey, receipt: CheckoutReceipt, invoice: Invoice, quote: Quote, claim: Claim,
) {
  const { tenantId } = where;
  const items = lines(invoice.lineItems);
  const { data: customer } = await callInternalService<{ data: { id: string; name: string; taxId?: string; vatNumber?: string } }>({
    service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
    tenantId, path: '/api/v1/internal/accounts/' + encodeURIComponent(invoice.accountId),
  });
  if (customer?.id !== invoice.accountId || !customer.name) {
    throw new NexusError('BUYER_MISMATCH', 'Confirm the legal buyer before issuing this invoice.', 422);
  }
  const buyerTaxId = quote.buyerTaxReg || customer.vatNumber || customer.taxId || undefined;
  const issuedAt = invoice.createdAt.toISOString();
  const invoiceId = invoice.id;
  const legalEntityId = receipt.legalEntityId;
  const withholding = amount((invoice as Invoice & { withholdingAmount?: unknown }).withholdingAmount);
  await usageGuard.check(tenantId, 'e_invoices', invoiceId);
  await claim('INVOICED', 'CLEARING');
  let submitted = false;
  let providerResult: { status: string; documentUuid?: string | null } | undefined;
  try {
    // Keep the ICV allocation and previous-hash chain serialized per entity.
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "LegalEntity" WHERE "tenantId"=${tenantId} AND id=${legalEntityId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "tenantId"=${tenantId} AND id=${invoiceId} FOR UPDATE`;
      await tx.invoice.findFirstOrThrow({ where: { tenantId, id: invoiceId, updatedAt: invoice.updatedAt } });
      if (await tx.zatcaSubmission.findFirst({ where: { tenantId, invoiceId } })) {
        throw new NexusError('CLEARANCE_EXISTS', 'This invoice already has a tax submission. Reconcile it before checkout.', 409);
      }
      const entity = await tx.legalEntity.findFirstOrThrow({ where: { tenantId, id: legalEntityId, isActive: true } });
      if (entity.complianceDriver === 'NONE') throw new NexusError('CLEARANCE_REQUIRED', 'No tax driver configured.', 422);
      const adapter = getTaxComplianceAdapter(entity.complianceDriver);
      const icv = entity.complianceDriver === 'ZATCA_SA_V2'
        ? await allocateLegalEntitySequence(tx, tenantId, legalEntityId, 'ZATCA_ICV') : undefined;
      const canonical: CanonicalTaxInvoice = {
        invoiceId, tenantId, invoiceNumber: invoice.invoiceNumber, documentUuid: receipt.documentUuid,
        issueDate: issuedAt.slice(0, 10), issueTime: issuedAt.slice(11, 19), invoiceType: 'STANDARD',
        currency: invoice.currency, seller: {
          legalEntityId, name: entity.legalName, trn: entity.taxRegistrationNo, countryCode: entity.countryCode,
          address: entity.addressJson as CanonicalTaxInvoice['seller']['address'], commercialRegNo: entity.commercialRegNo,
        },
        buyer: { name: customer.name, trn: buyerTaxId, type: buyerTaxId ? 'B' : 'P' },
        // Decimal math ends at the existing tax adapter's numeric DTO boundary.
        lineItems: items.map(row => ({
          description: row.description, itemCode: row.itemCode, itemCodeType: row.itemCodeType,
          sku: row.sku, unitCode: row.unitCode, quantity: row.quantity.toNumber(), unitPrice: row.unitPrice.toNumber(),
          discountAmount: row.discount.toNumber(), vatRate: row.taxRate.toNumber(),
          vatAmount: row.vatAmount.toNumber(), lineTotal: row.net.toNumber(),
        })),
        subtotal: amount(invoice.subtotal).toNumber(), discountTotal: amount(invoice.discountAmount).toNumber(),
        vatTotal: amount(invoice.taxAmount).toNumber(), total: amount(invoice.total).toNumber(), whtTotal: withholding.toNumber(),
        icv, previousHash: entity.lastInvoiceHash, driverConfig: entity.complianceConfig as Record<string, unknown> | null,
      };
      submitted = true;
      const result = await adapter.submit(canonical);
      providerResult = { status: result.status, documentUuid: result.documentUuid };
      if (result.simulated || result.status === 'NOT_COMPLIANT' || result.status === 'SKIPPED') submitted = false;
      if (result.simulated || result.status !== 'CLEARED' || result.errors.length || !result.documentUuid ||
          !result.invoiceHash || result.driver !== entity.complianceDriver ||
          (entity.complianceDriver === 'ZATCA_SA_V2' && result.documentUuid !== receipt.documentUuid)) {
        throw new NexusError('CLEARANCE_REQUIRED', 'Invoice has no confirmed statutory clearance.', 422);
      }
      const clearanceId = result.documentUuid;
      await tx.legalEntity.update({ where: { tenantId, id: legalEntityId }, data: {
        ...(icv == null ? {} : { icvCounter: icv }), lastInvoiceHash: result.invoiceHash,
      } });
      await tx.zatcaSubmission.create({ data: {
        tenantId, invoiceId, invoiceNumber: invoice.invoiceNumber, status: 'CLEARED',
        zatcaUuid: clearanceId, invoiceHash: result.invoiceHash, qrCode: result.qrCode, clearanceStatus: result.clearanceStatus,
      } });
      await tx.outboxMessage.create({ data: {
        tenantId, topic: TOPICS.INVOICES, key: invoiceId, eventType: 'invoice.cleared',
        aggregateId: invoiceId, aggregateType: 'invoice', correlationId: receipt.evidence.messageId,
        headers: { eventType: 'invoice.cleared', source: 'finance-service', tenantId },
        payload: {
          type: 'invoice.cleared', tenantId, invoiceId, invoiceNumber: invoice.invoiceNumber,
          accountId: invoice.accountId, currency: invoice.currency, legalEntityId, clearanceUuid: clearanceId,
          issuedAt, ...(invoice.dueDate ? { dueAt: invoice.dueDate.toISOString() } : {}),
          withholdingTaxAmount: withholding.toString(), customer: { name: customer.name, taxId: buyerTaxId ?? null },
          lines: items.map(row => ({ description: row.description, quantity: row.quantity.toString(),
            unitPrice: row.listPrice.toString(), discountAmount: row.discount.toString(), taxRate: row.taxRate.toString() })),
        },
      } });
      receipt.clearanceId = clearanceId;
      await tx.cpqTransitionLedger.update({ where, data: { status: 'CLEARED', result: receipt } });
    }, { timeout: 50000 });
  } catch (error) {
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
  const other = invoice as Invoice & { withholdingAmount?: unknown; pendingChequeAmount?: unknown };
  const due = amount(invoice.total).minus(amount(invoice.paidAmount)).minus(amount(other.withholdingAmount))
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
