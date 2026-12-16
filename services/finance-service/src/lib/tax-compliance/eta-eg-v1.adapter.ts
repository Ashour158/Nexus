import crypto from 'node:crypto';
import { Decimal } from 'decimal.js';
import { createHttpClient } from '@nexus/service-utils';
import {
  normalizeRatePercent,
  type CanonicalTaxInvoice,
  type TaxClearanceResult,
  type TaxComplianceAdapter,
  type TaxComplianceValidationIssue,
} from './types.js';

const EGYPT_TRN_REGEX = /^\d{9}$/;

function round5(value: Decimal): number {
  return value.toDecimalPlaces(5, Decimal.ROUND_HALF_UP).toNumber();
}

function mapEtaDocumentType(type: CanonicalTaxInvoice['invoiceType']): 'I' | 'C' | 'D' {
  if (type === 'CREDIT_NOTE') return 'C';
  if (type === 'DEBIT_NOTE') return 'D';
  return 'I';
}

/**
 * Deterministic Egypt ETA canonical serialization (uppercase keys, quoted string
 * literals) used before SHA-256 digesting and optional HSM CAdES-BES signing.
 */
export function canonicalizeEtaDocument(doc: unknown): string {
  if (doc === null || doc === undefined) return '';
  if (typeof doc !== 'object') return `"${String(doc)}"`;
  if (Array.isArray(doc)) {
    return doc.map((item) => canonicalizeEtaDocument(item)).join('');
  }
  const obj = doc as Record<string, unknown>;
  let out = '';
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (val === undefined) continue;
    const upperKey = `"${key.toUpperCase()}"`;
    if (Array.isArray(val)) {
      out += upperKey;
      for (const el of val) {
        out += upperKey + canonicalizeEtaDocument(el);
      }
    } else {
      out += upperKey + canonicalizeEtaDocument(val);
    }
  }
  return out;
}

export function buildEtaEgyptDocument(invoice: CanonicalTaxInvoice): {
  documentUuid: string;
  document: Record<string, unknown>;
  canonicalString: string;
  invoiceHash: string;
} {
  const documentUuid = invoice.documentUuid ?? crypto.randomUUID();
  const currency = invoice.currency || 'EGP';
  const fxRate = currency === 'EGP' ? 0 : (invoice.exchangeRateToBase ?? 1);
  const dateTimeIssued = `${invoice.issueDate}T${invoice.issueTime}Z`;

  let totalSales = new Decimal(0);
  let totalDiscount = new Decimal(0);
  let netAmount = new Decimal(0);
  let totalVat = new Decimal(0);
  let totalWht = new Decimal(0);

  const invoiceLines = invoice.lineItems.map((line, index) => {
    const qty = new Decimal(line.quantity);
    const unitPrice = new Decimal(line.unitPrice);
    const salesTotal = qty.times(unitPrice);
    const discount = new Decimal(line.discountAmount ?? 0);
    const netTotal = salesTotal.minus(discount);
    const vatPct = normalizeRatePercent(line.vatRate);
    const vatAmt = new Decimal(line.vatAmount);
    const whtPct = line.whtRate !== undefined ? normalizeRatePercent(line.whtRate) : 0;
    const whtAmt = new Decimal(line.whtAmount ?? 0);
    const lineTotal = netTotal.plus(vatAmt).minus(whtAmt);

    totalSales = totalSales.plus(salesTotal);
    totalDiscount = totalDiscount.plus(discount);
    netAmount = netAmount.plus(netTotal);
    totalVat = totalVat.plus(vatAmt);
    totalWht = totalWht.plus(whtAmt);

    const taxableItems: Array<{
      taxType: string;
      amount: number;
      subType: string;
      rate: number;
    }> = [
      {
        taxType: 'T1', // Value Added Tax
        amount: round5(vatAmt),
        subType: vatPct > 0 ? 'V009' : 'V001',
        rate: Number(vatPct.toFixed(2)),
      },
    ];

    if (whtAmt.gt(0) || whtPct > 0) {
      taxableItems.push({
        taxType: 'T4', // Withholding Tax (WHT)
        amount: round5(whtAmt),
        subType: 'W016',
        rate: Number(whtPct.toFixed(2)),
      });
    }

    const amountEgp = currency === 'EGP' ? unitPrice : unitPrice.times(fxRate);

    return {
      description: line.description,
      itemType: line.itemCodeType ?? 'EGS',
      itemCode: line.itemCode ?? `EG-${invoice.seller.trn}-${line.sku ?? index + 1}`,
      unitType: line.unitCode ?? 'EA',
      quantity: round5(qty),
      internalCode: line.sku ?? `LINE-${index + 1}`,
      salesTotal: round5(salesTotal),
      total: round5(lineTotal),
      valueDifference: 0,
      totalTaxableFees: 0,
      netTotal: round5(netTotal),
      itemsDiscount: 0,
      unitValue: {
        currencySold: currency,
        amountEGP: round5(amountEgp),
        ...(currency !== 'EGP'
          ? {
              amountSold: round5(unitPrice),
              currencyExchangeRate: round5(new Decimal(fxRate)),
            }
          : {}),
      },
      discount: {
        rate: salesTotal.gt(0) ? round5(discount.div(salesTotal).times(100)) : 0,
        amount: round5(discount),
      },
      taxableItems,
    };
  });

  const taxTotals: Array<{ taxType: string; amount: number }> = [
    { taxType: 'T1', amount: round5(totalVat) },
  ];
  if (totalWht.gt(0)) {
    taxTotals.push({ taxType: 'T4', amount: round5(totalWht) });
  }

  const totalAmount = netAmount.plus(totalVat).minus(totalWht);
  const sellerAddr = invoice.seller.address ?? {};
  const buyerAddr = invoice.buyer.address ?? {};

  const document: Record<string, unknown> = {
    issuer: {
      address: {
        branchID: '0',
        country: invoice.seller.countryCode || 'EG',
        governate: sellerAddr.region ?? 'Cairo',
        regionCity: sellerAddr.city ?? 'Cairo',
        street: sellerAddr.street ?? 'N/A',
        buildingNumber: sellerAddr.buildingNumber ?? '1',
        postalCode: sellerAddr.postalCode ?? '',
      },
      type: 'B',
      id: invoice.seller.trn,
      name: invoice.seller.name,
    },
    receiver: {
      address: {
        country: invoice.buyer.countryCode ?? 'EG',
        governate: buyerAddr.region ?? 'Cairo',
        regionCity: buyerAddr.city ?? 'Cairo',
        street: buyerAddr.street ?? 'N/A',
        buildingNumber: buyerAddr.buildingNumber ?? '1',
      },
      type: invoice.buyer.type ?? (invoice.buyer.trn ? 'B' : 'P'),
      ...(invoice.buyer.trn ? { id: invoice.buyer.trn } : {}),
      name: invoice.buyer.name,
    },
    documentType: mapEtaDocumentType(invoice.invoiceType),
    documentTypeVersion: '1.0',
    dateTimeIssued,
    taxpayerActivityCode: invoice.seller.activityCode ?? '4651',
    internalID: invoice.invoiceNumber,
    invoiceLines,
    totalDiscountAmount: round5(totalDiscount),
    totalSalesAmount: round5(totalSales),
    netAmount: round5(netAmount),
    taxTotals,
    totalAmount: round5(totalAmount),
    extraDiscountAmount: 0,
    totalItemsDiscountAmount: 0,
  };

  const canonicalString = canonicalizeEtaDocument(document);
  const invoiceHash = crypto
    .createHash('sha256')
    .update(canonicalString, 'utf8')
    .digest('base64');

  return {
    documentUuid,
    document,
    canonicalString,
    invoiceHash,
  };
}

export class EtaEgV1Adapter implements TaxComplianceAdapter {
  readonly driver = 'ETA_EG_V1' as const;

  validate(invoice: CanonicalTaxInvoice): TaxComplianceValidationIssue[] {
    const issues: TaxComplianceValidationIssue[] = [];

    if (!EGYPT_TRN_REGEX.test(invoice.seller.trn?.trim() ?? '')) {
      issues.push({
        code: 'ETA_INVALID_SELLER_TRN',
        field: 'seller.trn',
        message: 'Egypt ETA issuer Tax Registration Number (TRN) must be exactly 9 digits.',
        severity: 'ERROR',
      });
    }

    if (!invoice.seller.name?.trim()) {
      issues.push({
        code: 'ETA_SELLER_NAME_REQUIRED',
        field: 'seller.name',
        message: 'Issuer legal name is required for Egypt ETA.',
        severity: 'ERROR',
      });
    }

    if (
      invoice.buyer.type === 'B' &&
      invoice.buyer.trn &&
      !EGYPT_TRN_REGEX.test(invoice.buyer.trn.trim())
    ) {
      issues.push({
        code: 'ETA_INVALID_BUYER_TRN',
        field: 'buyer.trn',
        message: 'Egypt B2B buyer TRN should be 9 digits.',
        severity: 'WARNING',
      });
    }

    if (!invoice.lineItems || invoice.lineItems.length === 0) {
      issues.push({
        code: 'ETA_EMPTY_LINES',
        field: 'lineItems',
        message: 'At least one invoice line is required for Egypt ETA.',
        severity: 'ERROR',
      });
    }

    return issues;
  }

  buildPayload(invoice: CanonicalTaxInvoice) {
    const built = buildEtaEgyptDocument(invoice);
    return {
      documentUuid: built.documentUuid,
      payload: JSON.stringify(built.document, null, 2),
      invoiceHash: built.invoiceHash,
      payloadFormat: 'ETA_JSON' as const,
    };
  }

  async submit(invoice: CanonicalTaxInvoice): Promise<TaxClearanceResult> {
    const validation = this.validate(invoice);
    const blockingErrors = validation.filter((i) => i.severity === 'ERROR');
    const warnings = validation
      .filter((i) => i.severity === 'WARNING')
      .map((i) => i.message);

    const built = buildEtaEgyptDocument(invoice);
    const rawPayload = JSON.stringify(built.document);

    if (blockingErrors.length > 0) {
      return {
        driver: this.driver,
        status: 'NOT_COMPLIANT',
        documentUuid: built.documentUuid,
        invoiceHash: built.invoiceHash,
        payloadFormat: 'ETA_JSON',
        warnings,
        errors: blockingErrors.map((e) => e.message),
      };
    }

    const cfg = invoice.driverConfig ?? {};
    const apiUrl =
      (typeof cfg.apiUrl === 'string' && cfg.apiUrl) || process.env.ETA_API_URL;
    const accessToken =
      (typeof cfg.accessToken === 'string' && cfg.accessToken) ||
      process.env.ETA_ACCESS_TOKEN;
    const signerUrl =
      (typeof cfg.signerUrl === 'string' && cfg.signerUrl) || process.env.ETA_SIGNER_URL;

    if (!apiUrl || !accessToken) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(
          'Egypt ETA credentials not configured on LegalEntity or environment — cannot submit invoice in production'
        );
      }
      return {
        driver: this.driver,
        status: 'SUBMITTED',
        documentUuid: built.documentUuid,
        submissionId: `ETA-SIM-${built.documentUuid.slice(0, 8)}`,
        clearanceStatus: 'VALID',
        invoiceHash: built.invoiceHash,
        signedPayload: rawPayload,
        payloadFormat: 'ETA_JSON',
        warnings: [
          ...warnings,
          'Egypt ETA credentials not configured — simulated v1.0 submission (dev only)',
        ],
        errors: [],
        simulated: true,
      };
    }

    let signedDoc: Record<string, unknown> = built.document;
    if (signerUrl) {
      try {
        const signerClient = createHttpClient({
          baseURL: signerUrl,
          headers: { 'Content-Type': 'application/json' },
          timeoutMs: 10_000,
          maxRetries: 2,
        });
        const signRes = await signerClient.post<{ signature: string }>('/sign', {
          canonicalString: built.canonicalString,
        });
        signedDoc = {
          ...built.document,
          signatures: [{ signatureType: 'I', value: signRes.signature }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          driver: this.driver,
          status: 'ERROR',
          documentUuid: built.documentUuid,
          invoiceHash: built.invoiceHash,
          payloadFormat: 'ETA_JSON',
          warnings,
          errors: [`Egypt ETA HSM signer error: ${message}`],
        };
      }
    }

    const etaClient = createHttpClient({
      baseURL: apiUrl,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      timeoutMs: 15_000,
      maxRetries: 3,
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
    });

    try {
      const response = await etaClient.post<{
        submissionId?: string;
        acceptedDocuments?: Array<{ uuid: string; internalId: string }>;
        rejectedDocuments?: Array<{
          internalId: string;
          error?: { message?: string; details?: Array<{ message?: string }> };
        }>;
      }>('/api/v1.0/documentsubmissions', {
        documents: [signedDoc],
      });

      const accepted = response.acceptedDocuments?.[0];
      const rejected = response.rejectedDocuments?.[0];
      if (accepted) {
        return {
          driver: this.driver,
          status: 'SUBMITTED',
          documentUuid: accepted.uuid || built.documentUuid,
          submissionId: response.submissionId,
          clearanceStatus: 'ACCEPTED',
          invoiceHash: built.invoiceHash,
          signedPayload: JSON.stringify(signedDoc),
          payloadFormat: 'ETA_JSON',
          warnings,
          errors: [],
          simulated: false,
        };
      }

      const detailErrors =
        rejected?.error?.details?.map((d) => d.message).filter((m): m is string => Boolean(m)) ??
        [];
      if (rejected?.error?.message) detailErrors.unshift(rejected.error.message);

      return {
        driver: this.driver,
        status: 'NOT_COMPLIANT',
        documentUuid: built.documentUuid,
        submissionId: response.submissionId,
        clearanceStatus: 'REJECTED',
        invoiceHash: built.invoiceHash,
        signedPayload: JSON.stringify(signedDoc),
        payloadFormat: 'ETA_JSON',
        warnings,
        errors: detailErrors.length > 0 ? detailErrors : ['Egypt ETA rejected document'],
        simulated: false,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        driver: this.driver,
        status: 'ERROR',
        documentUuid: built.documentUuid,
        invoiceHash: built.invoiceHash,
        payloadFormat: 'ETA_JSON',
        warnings,
        errors: [`Egypt ETA API error: ${message}`],
      };
    }
  }
}
