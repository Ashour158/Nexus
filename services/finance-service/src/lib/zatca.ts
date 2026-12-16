import {
  ZatcaSaV2Adapter,
  type CanonicalTaxInvoice,
} from './tax-compliance/index.js';

export type ZatcaInvoice = {
  invoiceId: string;
  tenantId: string;
  invoiceNumber: string;
  issueDate: string;
  issueTime: string;
  invoiceType: 'STANDARD' | 'SIMPLIFIED';
  currency: string;
  sellerName: string;
  sellerTrn: string;
  buyerName: string;
  buyerTrn?: string;
  lineItems: Array<{
    description: string;
    quantity: number;
    unitPrice: number;
    vatRate: number;
    vatAmount: number;
    lineTotal: number;
  }>;
  subtotal: number;
  vatTotal: number;
  total: number;
  icv?: number;
  previousHash?: string;
  driverConfig?: Record<string, unknown> | null;
};

export type ZatcaSubmissionResult = {
  status: 'CLEARED' | 'REPORTED' | 'NOT_COMPLIANT' | 'ERROR';
  clearanceStatus?: string;
  reportingStatus?: string;
  warnings?: string[];
  errors?: string[];
  zatcaUuid?: string;
  qrCode?: string;
  invoiceHash?: string;
  icv?: number;
  previousHash?: string;
};

const defaultAdapter = new ZatcaSaV2Adapter();

/**
 * Backward-compatible facade over `ZatcaSaV2Adapter`.
 * Fixes Phase 2 binary TLV QR encoding, canonical UBL 2.1 XML hashing,
 * deterministic UUID parity, and ICV/PIH hash chaining.
 */
export async function submitToZatca(invoice: ZatcaInvoice): Promise<ZatcaSubmissionResult> {
  const canonical: CanonicalTaxInvoice = {
    invoiceId: invoice.invoiceId,
    tenantId: invoice.tenantId,
    invoiceNumber: invoice.invoiceNumber,
    issueDate: invoice.issueDate,
    issueTime: invoice.issueTime,
    invoiceType: invoice.invoiceType,
    currency: invoice.currency,
    seller: {
      name: invoice.sellerName,
      trn: invoice.sellerTrn,
      countryCode: 'SA',
    },
    buyer: {
      name: invoice.buyerName,
      trn: invoice.buyerTrn,
      type: invoice.buyerTrn ? 'B' : 'P',
      countryCode: 'SA',
    },
    lineItems: invoice.lineItems,
    subtotal: invoice.subtotal,
    vatTotal: invoice.vatTotal,
    total: invoice.total,
    icv: invoice.icv,
    previousHash: invoice.previousHash,
    driverConfig: invoice.driverConfig,
  };

  const result = await defaultAdapter.submit(canonical);
  const mappedStatus: ZatcaSubmissionResult['status'] =
    result.status === 'CLEARED' ||
    result.status === 'REPORTED' ||
    result.status === 'NOT_COMPLIANT' ||
    result.status === 'ERROR'
      ? result.status
      : 'ERROR';

  return {
    status: mappedStatus,
    clearanceStatus: result.clearanceStatus,
    reportingStatus: result.reportingStatus,
    warnings: result.warnings.length > 0 ? result.warnings : undefined,
    errors: result.errors.length > 0 ? result.errors : undefined,
    zatcaUuid: result.documentUuid,
    qrCode: result.qrCode,
    invoiceHash: result.invoiceHash,
    icv: result.icv,
    previousHash: result.previousHash,
  };
}
