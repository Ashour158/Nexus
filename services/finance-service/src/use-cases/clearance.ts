import { assertServiceBilling, verifyServiceClearance } from '../services/service-estimates.js';
import { issueDetails, recordedIssuer } from '../lib/issuer.js';
import { checkBillingCurrency } from '../lib/settlement-engine.js';
import { externalProvidersEnabled, jurisdictionEnabled } from '../lib/external-providers.js';
import { taxScope } from '../services/withholding.service.js';
import { Decimal } from 'decimal.js';
import { TOPICS } from '@nexus/kafka';
import { NexusError, usageGuard } from '@nexus/service-utils';
import type { Prisma, Invoice } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { allocateLegalEntitySequence } from '../lib/document-sequence.js';
import { getTaxComplianceAdapter, type CanonicalTaxInvoice, type TaxComplianceDriverType, type TaxClearanceResult } from '../lib/tax-compliance/index.js';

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
      description: String(row.description ?? row.productName ?? 'Line item'), sku: row.sku, whtRate: row.whtRate, whtAmount: row.whtAmount, itemCode: row.itemCode,
      itemCodeType: row.itemCodeType, unitCode: row.unitCode, quantity, unitPrice, discount, vatAmount, net,
      listPrice: amount(row.listPrice ?? row.unitPrice),
      taxRate: row.taxPercent == null && taxRate.lte(1) ? taxRate.mul(100) : taxRate,
    };
  });
}


interface Options {
  tenantId: string;
  legalEntityId: string;
  buyer: { name: string; trn?: string; countryCode?: string };
  driver?: TaxComplianceDriverType;
  invoiceType: CanonicalTaxInvoice['invoiceType'];
  documentUuid: string;
  correlationId: string;
  checkout?: {
    claim(): Promise<void>;
    submitting(): void;
    received(result: TaxClearanceResult): void;
    commit(tx: Prisma.TransactionClient, clearanceId: string): Promise<void>;
  };
}

// Return the adapter's diagnostics while rolling back provisional sequence allocations.
class RejectedSubmission extends Error {
  constructor(readonly result: TaxClearanceResult) { super(result.status); }
}

export async function submitInvoice(prisma: FinancePrisma, invoice: Invoice, options: Options) {
  const { tenantId, legalEntityId, checkout } = options;
  const invoiceId = invoice.id;
  if (!externalProvidersEnabled()) throw new NexusError('PROVIDER_DISABLED', 'External tax submission is disabled.', 503);
  checkBillingCurrency(invoice.currency);
  const issuer = taxScope(invoice.customFields).legalEntityId;
  if (invoice.tenantId !== tenantId || (issuer && issuer !== legalEntityId)) {
    throw new NexusError('ISSUER_MISMATCH', 'The invoice belongs to a different issuer.', 409);
  }
  if (invoice.status === 'VOID' || (!invoice.issuedAt && invoice.status !== 'DRAFT' && !invoice.submissionState)) {
    throw new NexusError('ISSUE_TIME_REQUIRED', 'Verify the original issue time before submission.', 409);
  }
  const seller = await prisma.legalEntity.findFirst({ where: { tenantId, id: legalEntityId, isActive: true } });
  if (!seller || !jurisdictionEnabled(seller.complianceDriver, seller.countryCode)) {
    throw new NexusError('PROVIDER_DISABLED', 'This issuer’s clearance provider is disabled.', 503);
  }
  const issued = invoice.issuedAt ?? new Date();
  const issuedAt = issued.toISOString();
  const items = lines(invoice.lineItems);
  const withholding = amount((invoice as Invoice & { withholdingAmount?: unknown }).withholdingAmount);
  await usageGuard.check(tenantId, 'e_invoices', invoiceId);
  await checkout?.claim();
  // Commit a reservation before any network call. A process crash, timeout or
  // failed commit leaves a durable reference that blocks duplicate issuance.
  const reserved = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "tenantId"=${tenantId} AND id=${invoiceId} FOR UPDATE`;
    const current = await tx.invoice.findFirstOrThrow({ where: { tenantId, id: invoiceId } });
    const previous = await tx.zatcaSubmission.findFirst({ where: { tenantId, invoiceId } });
    if (previous && checkout) throw new NexusError('CLEARANCE_EXISTS', 'This invoice already has a tax submission. Reconcile it before checkout.', 409);
    if (previous && ['CLEARED', 'REPORTED', 'SUBMITTED'].includes(previous.status)) {
      if (previous.legalEntityId && previous.legalEntityId !== legalEntityId) {
        throw new NexusError('ISSUER_MISMATCH', 'The submission belongs to another issuer.', 409);
      }
      return { replay: { ...previous, documentUuid: previous.zatcaUuid, replay: true, errors: [] as string[] } };
    }
    if (current.submissionState || current.clearedAt || current.status === 'VOID') {
      throw new NexusError('CLEARANCE_REVIEW', 'Reconcile the tax submission before proceeding.', 409);
    }
    // Tax submission itself can stamp issuedAt. A blocked service draft
    // must not bypass live clearance by entering through this route.
    if (current.status === 'DRAFT' && current.quoteId) {
      const release = await tx.serviceEstimate.findFirst({ where: { tenantId, quoteId: current.quoteId } });
      if (release) {
        if (!current.orderId || current.orderId !== release.orderId || release.accountId !== current.accountId) {
          throw new NexusError('SERVICE_APPROVAL_REQUIRED', 'Review the approved service order before clearance.', 409);
        }
        const order = await tx.salesOrder.findFirstOrThrow({ where: { tenantId, id: current.orderId } });
        assertServiceBilling(order, release);
        await verifyServiceClearance(release);
      }
    }
    await tx.invoice.update({ where: { tenantId, id: invoiceId, updatedAt: invoice.updatedAt },
      data: { submissionState: 'SUBMITTING', submissionRef: options.documentUuid } });
    return { previous };
  });
  if (reserved.replay) return reserved.replay;
  const { previous } = reserved;
  let uncertain = false;
  try {
    return await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "LegalEntity" WHERE "tenantId"=${tenantId} AND id=${legalEntityId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "tenantId"=${tenantId} AND id=${invoiceId} FOR UPDATE`;
      await tx.invoice.findFirstOrThrow({ where: { tenantId, id: invoiceId,
        submissionState: 'SUBMITTING', submissionRef: options.documentUuid } });
      const entity = await tx.legalEntity.findFirstOrThrow({ where: { tenantId, id: legalEntityId, isActive: true } });
      if (invoice.issuedAt && invoice.issuerSnapshot) {
        const prior = recordedIssuer(invoice.issuerSnapshot);
        if (prior.id !== entity.id || prior.legalName !== entity.legalName ||
            prior.taxRegistrationNo !== entity.taxRegistrationNo || prior.countryCode !== entity.countryCode) {
          throw new NexusError('ISSUER_MISMATCH', 'The original invoice issuer no longer matches the selected entity.', 409);
        }
      }
      const driver = options.driver ?? entity.complianceDriver;
      if (checkout && driver === 'NONE') throw new NexusError('CLEARANCE_REQUIRED', 'No tax driver configured.', 422);
      if (driver !== entity.complianceDriver) throw new NexusError('DRIVER_MISMATCH', 'Use the configured issuer tax driver.', 422);
      if (!jurisdictionEnabled(driver, entity.countryCode)) throw new NexusError('PROVIDER_DISABLED', 'Tax provider is disabled.', 503);
      const adapter = getTaxComplianceAdapter(driver);
      const icv = driver === 'ZATCA_SA_V2'
        ? await allocateLegalEntitySequence(tx, tenantId, legalEntityId, 'ZATCA_ICV') : undefined;
      const canonical: CanonicalTaxInvoice = {
        invoiceId, tenantId, invoiceNumber: invoice.invoiceNumber, documentUuid: options.documentUuid,
        issueDate: issuedAt.slice(0, 10), issueTime: issuedAt.slice(11, 19), invoiceType: options.invoiceType,
        currency: invoice.currency, seller: {
          legalEntityId, name: entity.legalName, trn: entity.taxRegistrationNo, countryCode: entity.countryCode,
          address: entity.addressJson as CanonicalTaxInvoice['seller']['address'], commercialRegNo: entity.commercialRegNo,
        },
        buyer: { name: options.buyer.name, trn: options.buyer.trn, countryCode: options.buyer.countryCode ?? entity.countryCode, type: options.buyer.trn ? 'B' : 'P' },
        // Decimal math ends at the existing tax adapter's numeric DTO boundary.
        lineItems: items.map(row => ({
          description: row.description, itemCode: row.itemCode, itemCodeType: row.itemCodeType,
          sku: row.sku, unitCode: row.unitCode, quantity: row.quantity.toNumber(), unitPrice: row.unitPrice.toNumber(),
          discountAmount: row.discount.toNumber(), vatRate: row.taxRate.toNumber(),
          whtRate: row.whtRate, whtAmount: row.whtAmount, vatAmount: row.vatAmount.toNumber(), lineTotal: row.net.toNumber(),
        })),
        subtotal: amount(invoice.subtotal).toNumber(), discountTotal: amount(invoice.discountAmount).toNumber(),
        vatTotal: amount(invoice.taxAmount).toNumber(), total: amount(invoice.total).toNumber(), whtTotal: withholding.toNumber(),
        icv, previousHash: entity.lastInvoiceHash, driverConfig: entity.complianceConfig as Record<string, unknown> | null,
      };
      checkout?.submitting();
      uncertain = true;
      const result = await adapter.submit(canonical);
      if (result.simulated || ['NOT_COMPLIANT', 'SKIPPED'].includes(result.status)) uncertain = false;
      checkout?.received(result);
      const cleared = result.status === 'CLEARED';
      if (result.simulated || !Array.isArray(result.errors) || result.errors.length || !result.documentUuid || !result.invoiceHash ||
          result.driver !== driver || (driver === 'ZATCA_SA_V2' && result.documentUuid !== options.documentUuid) ||
          (!cleared && (checkout || !['REPORTED', 'SUBMITTED'].includes(result.status)))) {
        if (checkout) throw new NexusError('CLEARANCE_REQUIRED', 'Invoice has no confirmed statutory clearance.', 422);
        if (result.simulated || ['ERROR', 'NOT_COMPLIANT', 'SKIPPED'].includes(result.status)) throw new RejectedSubmission(result);
        throw new NexusError('CLEARANCE_REVIEW', 'Reconcile the tax submission before proceeding.', 409);
      }
      const clearanceId = result.documentUuid;
      await tx.legalEntity.update({ where: { tenantId, id: legalEntityId }, data: {
        ...(icv == null ? {} : { icvCounter: icv }), lastInvoiceHash: result.invoiceHash,
      } });
      const submittedAt = new Date();
      const fields = invoice.customFields as Record<string, Prisma.InputJsonValue> | null;
      await tx.invoice.update({ where: { tenantId, id: invoiceId, submissionRef: options.documentUuid },
        data: { issuedAt: issued, ...(!invoice.issuedAt && { issuerSnapshot: issueDetails(entity) }), submissionState: result.status, clearedAt: cleared ? submittedAt : null,
          ...(!issuer && { customFields: { ...fields, legalEntityId } }) } });
      // Driver configuration contains credentials. Never persist it in the snapshot.
      const data = {
        legalEntityId, submittedAt,
        documentSnapshot: JSON.parse(JSON.stringify({ ...canonical, driverConfig: undefined })) as Prisma.InputJsonValue,
        tenantId, invoiceId, invoiceNumber: invoice.invoiceNumber, status: result.status, zatcaUuid: clearanceId,
        invoiceHash: result.invoiceHash, qrCode: result.qrCode, clearanceStatus: result.clearanceStatus ?? result.reportingStatus,
        warnings: result.warnings ?? [], errors: result.errors,
      };
      if (previous) await tx.zatcaSubmission.update({ where: { invoiceId }, data: { ...data, retryCount: { increment: 1 } } });
      else await tx.zatcaSubmission.create({ data });
      if (cleared && (options.invoiceType === 'STANDARD' || options.invoiceType === 'SIMPLIFIED')) {
        await tx.outboxMessage.create({ data: {
          tenantId, topic: TOPICS.INVOICES, key: invoiceId, eventType: 'invoice.cleared',
          aggregateId: invoiceId, aggregateType: 'invoice', correlationId: options.correlationId,
          headers: { eventType: 'invoice.cleared', source: 'finance-service', tenantId },
          payload: {
            type: 'invoice.cleared', tenantId, invoiceId, invoiceNumber: invoice.invoiceNumber,
            accountId: invoice.accountId, currency: invoice.currency, legalEntityId, clearanceUuid: clearanceId,
            issuedAt, ...(invoice.dueDate ? { dueAt: invoice.dueDate.toISOString() } : {}),
            withholdingTaxAmount: withholding.toString(), customer: { name: options.buyer.name, taxId: options.buyer.trn ?? null },
            lines: items.map(row => ({ description: row.description, quantity: row.quantity.toString(),
              unitPrice: row.listPrice.toString(), discountAmount: row.discount.toString(), taxRate: row.taxRate.toString() })),
          },
        } });
      }
      await checkout?.commit(tx, clearanceId);
      return result;
    }, { timeout: 50000 });
  } catch (error) {
    if (error instanceof Error && error.message.includes('credentials not configured')) uncertain = false;
    await prisma.invoice.updateMany({ where: { tenantId, id: invoiceId,
      submissionRef: options.documentUuid, submissionState: 'SUBMITTING' },
      data: uncertain ? { submissionState: 'REVIEW' } : { submissionState: null, submissionRef: null },
    });
    if (error instanceof RejectedSubmission && !uncertain) return error.result;
    throw error;
  }
}
