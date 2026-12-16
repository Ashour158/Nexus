/**
 * Pluggable Regional E-Invoicing & Tax Compliance Adapter Contracts (v2.0 Engine 7).
 *
 * Drivers:
 * - `NONE`           — no statutory clearance (passthrough, still computes canonical hash)
 * - `ZATCA_SA_V2`    — Saudi Arabia ZATCA Fatoora Phase 2 (UBL 2.1, C14N XML hash, binary TLV tags 1–9, ICV/PIH, XAdES-BES)
 * - `ETA_EG_V1`      — Egypt ETA e-Invoicing JSON v1.0 (9-digit TRN, GS1/EGS codes, T1 VAT + T4 WHT)
 * - `FTA_AE_PEPPOL`  — UAE FTA / Peppol PINT AE UBL 2.1 (`urn:peppol:pint:billing-1@ae-1`, 15-digit TRN)
 */

export type TaxComplianceDriverType =
  | 'NONE'
  | 'ZATCA_SA_V2'
  | 'ETA_EG_V1'
  | 'FTA_AE_PEPPOL';

export type ComplianceAddress = {
  street?: string;
  buildingNumber?: string;
  city?: string;
  postalCode?: string;
  region?: string;
  countryCode?: string;
};

export type LegalEntityProfile = {
  id: string;
  tenantId: string;
  code: string;
  legalName: string;
  commercialRegNo?: string | null;
  taxRegistrationNo: string;
  countryCode: string;
  baseCurrency: string;
  address?: ComplianceAddress | null;
  complianceDriver: TaxComplianceDriverType;
  complianceConfig?: Record<string, unknown> | null;
  icvCounter: number;
  lastInvoiceHash?: string | null;
};

export type CanonicalTaxLineItem = {
  description: string;
  sku?: string;
  itemCode?: string;
  itemCodeType?: 'GS1' | 'EGS';
  unitCode?: string;
  quantity: number;
  unitPrice: number;
  discountAmount?: number;
  /** VAT rate as a decimal fraction (e.g. 0.15 for 15%) or percentage (15 → normalized). */
  vatRate: number;
  vatAmount: number;
  /** Optional withholding tax rate (e.g. 0.01 / 0.03 for Egypt ETA T4). */
  whtRate?: number;
  whtAmount?: number;
  taxCategoryCode?: 'S' | 'Z' | 'E' | 'O';
  lineTotal: number;
};

export type CanonicalTaxInvoice = {
  invoiceId: string;
  tenantId: string;
  invoiceNumber: string;
  /** Deterministic document UUID shared between XML/JSON payload and clearance API request. */
  documentUuid?: string;
  issueDate: string; // YYYY-MM-DD
  issueTime: string; // HH:mm:ss
  invoiceType: 'STANDARD' | 'SIMPLIFIED' | 'CREDIT_NOTE' | 'DEBIT_NOTE';
  currency: string;
  exchangeRateToBase?: number;
  seller: {
    legalEntityId?: string;
    name: string;
    trn: string;
    commercialRegNo?: string | null;
    countryCode: string;
    activityCode?: string;
    address?: ComplianceAddress | null;
  };
  buyer: {
    name: string;
    trn?: string;
    type?: 'B' | 'P' | 'F';
    countryCode?: string;
    address?: ComplianceAddress | null;
  };
  lineItems: CanonicalTaxLineItem[];
  subtotal: number;
  discountTotal?: number;
  vatTotal: number;
  whtTotal?: number;
  total: number;
  /** Monotonic gap-free Invoice Counter Value (ICV) allocated per LegalEntity. */
  icv?: number;
  /** Previous Invoice Hash (PIH) for hash-chained regimes such as ZATCA Phase 2. */
  previousHash?: string | null;
  /** Optional driver-specific configuration / credentials (e.g. CSID, privateKeyPem, apiUrl). */
  driverConfig?: Record<string, unknown> | null;
};

export type TaxComplianceValidationIssue = {
  code: string;
  field: string;
  message: string;
  severity: 'ERROR' | 'WARNING';
};

export type TaxClearanceStatus =
  | 'CLEARED'
  | 'REPORTED'
  | 'SUBMITTED'
  | 'NOT_COMPLIANT'
  | 'SKIPPED'
  | 'ERROR';

export type TaxClearanceResult = {
  driver: TaxComplianceDriverType;
  status: TaxClearanceStatus;
  documentUuid: string;
  clearanceStatus?: string;
  reportingStatus?: string;
  submissionId?: string;
  invoiceHash: string;
  qrCode?: string;
  icv?: number;
  previousHash?: string;
  signedPayload?: string;
  payloadFormat: 'UBL_XML' | 'ETA_JSON' | 'NONE';
  warnings: string[];
  errors: string[];
  simulated?: boolean;
};

export interface TaxComplianceAdapter {
  readonly driver: TaxComplianceDriverType;
  validate(invoice: CanonicalTaxInvoice): TaxComplianceValidationIssue[];
  buildPayload(invoice: CanonicalTaxInvoice): {
    documentUuid: string;
    payload: string;
    invoiceHash: string;
    qrCode?: string;
    previousHash?: string;
    payloadFormat: 'UBL_XML' | 'ETA_JSON' | 'NONE';
  };
  submit(invoice: CanonicalTaxInvoice): Promise<TaxClearanceResult>;
}

/** Normalize VAT rate to percentage (e.g. 0.15 → 15, 15 → 15). */
export function normalizeRatePercent(rate: number): number {
  if (!Number.isFinite(rate) || rate < 0) return 0;
  return rate > 1 ? rate : rate * 100;
}

/** Escape XML text/attribute content safely. */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
