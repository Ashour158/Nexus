import crypto from 'node:crypto';
import { Decimal } from 'decimal.js';
import { createHttpClient } from '@nexus/service-utils';
import {
  escapeXml,
  normalizeRatePercent,
  type CanonicalTaxInvoice,
  type TaxClearanceResult,
  type TaxComplianceAdapter,
  type TaxComplianceValidationIssue,
} from './types.js';

const UAE_TRN_REGEX = /^\d{15}$/;
const PINT_AE_CUSTOMIZATION_ID = 'urn:peppol:pint:billing-1@ae-1';
const PINT_AE_PROFILE_ID = 'urn:peppol:bis:billing';

function fmt2(value: number): string {
  return new Decimal(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function hashCanonicalXml(xml: string): string {
  const canonical = xml
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/>\s+</g, '><')
    .trim();
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('base64');
}

export function buildPintAeUblXml(invoice: CanonicalTaxInvoice): {
  documentUuid: string;
  xml: string;
  invoiceHash: string;
} {
  const documentUuid = invoice.documentUuid ?? crypto.randomUUID();
  const currency = invoice.currency || 'AED';
  const typeCode =
    invoice.invoiceType === 'CREDIT_NOTE'
      ? '381'
      : invoice.invoiceType === 'DEBIT_NOTE'
        ? '383'
        : '380';

  const lineXml = invoice.lineItems
    .map((line, index) => {
      const vatPct = normalizeRatePercent(line.vatRate);
      const taxCat = line.taxCategoryCode ?? (vatPct > 0 ? 'S' : 'Z');
      return `  <cac:InvoiceLine>
    <cbc:ID>${index + 1}</cbc:ID>
    <cbc:InvoicedQuantity unitCode="${escapeXml(line.unitCode ?? 'EA')}">${line.quantity}</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="${escapeXml(currency)}">${fmt2(line.lineTotal)}</cbc:LineExtensionAmount>
    <cac:Item>
      <cbc:Name>${escapeXml(line.description)}</cbc:Name>
      <cac:ClassifiedTaxCategory>
        <cbc:ID>${taxCat}</cbc:ID>
        <cbc:Percent>${vatPct.toFixed(2)}</cbc:Percent>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="${escapeXml(currency)}">${fmt2(line.unitPrice)}</cbc:PriceAmount>
    </cac:Price>
  </cac:InvoiceLine>`;
    })
    .join('\n');

  const primaryVatPct =
    invoice.lineItems.length > 0
      ? normalizeRatePercent(invoice.lineItems[0].vatRate)
      : 5;
  const primaryTaxCat = primaryVatPct > 0 ? 'S' : 'Z';

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>${PINT_AE_CUSTOMIZATION_ID}</cbc:CustomizationID>
  <cbc:ProfileID>${PINT_AE_PROFILE_ID}</cbc:ProfileID>
  <cbc:ID>${escapeXml(invoice.invoiceNumber)}</cbc:ID>
  <cbc:UUID>${escapeXml(documentUuid)}</cbc:UUID>
  <cbc:IssueDate>${escapeXml(invoice.issueDate)}</cbc:IssueDate>
  <cbc:InvoiceTypeCode>${typeCode}</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>${escapeXml(currency)}</cbc:DocumentCurrencyCode>
  <cbc:TaxCurrencyCode>AED</cbc:TaxCurrencyCode>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cbc:EndpointID schemeID="0235">${escapeXml(invoice.seller.trn)}</cbc:EndpointID>
      <cac:PostalAddress>
        <cac:Country><cbc:IdentificationCode>${escapeXml(invoice.seller.countryCode || 'AE')}</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>
      <cac:PartyTaxScheme>
        <cbc:CompanyID>${escapeXml(invoice.seller.trn)}</cbc:CompanyID>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:PartyTaxScheme>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeXml(invoice.seller.name)}</cbc:RegistrationName>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      ${invoice.buyer.trn ? `<cbc:EndpointID schemeID="0235">${escapeXml(invoice.buyer.trn)}</cbc:EndpointID>` : ''}
      <cac:PostalAddress>
        <cac:Country><cbc:IdentificationCode>${escapeXml(invoice.buyer.countryCode ?? 'AE')}</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>
      ${invoice.buyer.trn ? `<cac:PartyTaxScheme><cbc:CompanyID>${escapeXml(invoice.buyer.trn)}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>` : ''}
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeXml(invoice.buyer.name)}</cbc:RegistrationName>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingCustomerParty>
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${escapeXml(currency)}">${fmt2(invoice.vatTotal)}</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${escapeXml(currency)}">${fmt2(invoice.subtotal)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${escapeXml(currency)}">${fmt2(invoice.vatTotal)}</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID>${primaryTaxCat}</cbc:ID>
        <cbc:Percent>${primaryVatPct.toFixed(2)}</cbc:Percent>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${escapeXml(currency)}">${fmt2(invoice.subtotal)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="${escapeXml(currency)}">${fmt2(invoice.subtotal)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="${escapeXml(currency)}">${fmt2(invoice.total)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="${escapeXml(currency)}">${fmt2(invoice.total)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${lineXml}
</Invoice>`;

  return {
    documentUuid,
    xml,
    invoiceHash: hashCanonicalXml(xml),
  };
}

export class FtaAePeppolAdapter implements TaxComplianceAdapter {
  readonly driver = 'FTA_AE_PEPPOL' as const;

  validate(invoice: CanonicalTaxInvoice): TaxComplianceValidationIssue[] {
    const issues: TaxComplianceValidationIssue[] = [];

    if (!UAE_TRN_REGEX.test(invoice.seller.trn?.trim() ?? '')) {
      issues.push({
        code: 'UAE_FTA_INVALID_SELLER_TRN',
        field: 'seller.trn',
        message: 'UAE FTA seller Tax Registration Number (TRN) must be exactly 15 digits.',
        severity: 'ERROR',
      });
    }

    if (!invoice.seller.name?.trim()) {
      issues.push({
        code: 'UAE_FTA_SELLER_NAME_REQUIRED',
        field: 'seller.name',
        message: 'Supplier legal name is required for UAE PINT AE e-invoicing.',
        severity: 'ERROR',
      });
    }

    if (invoice.buyer.trn && !UAE_TRN_REGEX.test(invoice.buyer.trn.trim())) {
      issues.push({
        code: 'UAE_FTA_INVALID_BUYER_TRN',
        field: 'buyer.trn',
        message: 'UAE buyer TRN must be 15 digits when supplied.',
        severity: 'WARNING',
      });
    }

    if (!invoice.lineItems || invoice.lineItems.length === 0) {
      issues.push({
        code: 'UAE_FTA_EMPTY_LINES',
        field: 'lineItems',
        message: 'At least one invoice line item is required for UAE PINT AE.',
        severity: 'ERROR',
      });
    }

    return issues;
  }

  buildPayload(invoice: CanonicalTaxInvoice) {
    const built = buildPintAeUblXml(invoice);
    return {
      documentUuid: built.documentUuid,
      payload: built.xml,
      invoiceHash: built.invoiceHash,
      payloadFormat: 'UBL_XML' as const,
    };
  }

  async submit(invoice: CanonicalTaxInvoice): Promise<TaxClearanceResult> {
    const validation = this.validate(invoice);
    const blockingErrors = validation.filter((i) => i.severity === 'ERROR');
    const warnings = validation
      .filter((i) => i.severity === 'WARNING')
      .map((i) => i.message);

    const built = this.buildPayload(invoice);

    if (blockingErrors.length > 0) {
      return {
        driver: this.driver,
        status: 'NOT_COMPLIANT',
        documentUuid: built.documentUuid,
        invoiceHash: built.invoiceHash,
        payloadFormat: 'UBL_XML',
        warnings,
        errors: blockingErrors.map((e) => e.message),
      };
    }

    const cfg = invoice.driverConfig ?? {};
    const aspUrl =
      (typeof cfg.apiUrl === 'string' && cfg.apiUrl) || process.env.UAE_ASP_API_URL;
    const aspApiKey =
      (typeof cfg.apiKey === 'string' && cfg.apiKey) || process.env.UAE_ASP_API_KEY;

    if (!aspUrl || !aspApiKey) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(
          'UAE FTA Accredited Service Provider (ASP) credentials not configured — cannot transmit PINT AE invoice in production'
        );
      }
      return {
        driver: this.driver,
        status: 'REPORTED',
        documentUuid: built.documentUuid,
        reportingStatus: 'TRANSMITTED',
        submissionId: `PINT-AE-SIM-${built.documentUuid.slice(0, 8)}`,
        invoiceHash: built.invoiceHash,
        signedPayload: built.payload,
        payloadFormat: 'UBL_XML',
        warnings: [
          ...warnings,
          'UAE ASP credentials not configured — simulated PINT AE Peppol transmission (dev only)',
        ],
        errors: [],
        simulated: true,
      };
    }

    const client = createHttpClient({
      baseURL: aspUrl,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aspApiKey}`,
      },
      timeoutMs: 15_000,
      maxRetries: 3,
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
    });

    try {
      const response = await client.post<{
        submissionId?: string;
        status?: string;
        errors?: string[];
        warnings?: string[];
      }>('/v1/peppol/invoices', {
        uuid: built.documentUuid,
        customizationId: PINT_AE_CUSTOMIZATION_ID,
        invoiceHash: built.invoiceHash,
        xmlBase64: Buffer.from(built.payload, 'utf8').toString('base64'),
      });

      const ok = response.status === 'TRANSMITTED' || response.status === 'REPORTED' || response.status === 'ACCEPTED';
      return {
        driver: this.driver,
        status: ok ? 'REPORTED' : 'NOT_COMPLIANT',
        documentUuid: built.documentUuid,
        reportingStatus: response.status,
        submissionId: response.submissionId,
        invoiceHash: built.invoiceHash,
        signedPayload: built.payload,
        payloadFormat: 'UBL_XML',
        warnings: [...warnings, ...(response.warnings ?? [])],
        errors: response.errors ?? [],
        simulated: false,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        driver: this.driver,
        status: 'ERROR',
        documentUuid: built.documentUuid,
        invoiceHash: built.invoiceHash,
        payloadFormat: 'UBL_XML',
        warnings,
        errors: [`UAE ASP Peppol API error: ${message}`],
      };
    }
  }
}
