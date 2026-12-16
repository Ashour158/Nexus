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

/**
 * ZATCA Phase 2 genesis Previous Invoice Hash (PIH) = Base64(SHA-256("0")).
 * Required by ZATCA Fatoora for ICV = 1 when no prior invoice exists for a LegalEntity.
 */
export const ZATCA_GENESIS_PIH = crypto
  .createHash('sha256')
  .update('0', 'utf8')
  .digest('base64');

const SAUDI_TRN_REGEX = /^3\d{13}3$/;

export type ZatcaTlvFields = {
  sellerName: string; // Tag 1
  sellerTrn: string; // Tag 2
  timestamp: string; // Tag 3 (ISO 8601)
  invoiceTotal: string; // Tag 4 (2 decimals)
  vatTotal: string; // Tag 5 (2 decimals)
  invoiceHash: string; // Tag 6 (Base64 SHA-256 of canonical XML)
  ecdsaSignature?: string; // Tag 7 (Base64 ECDSA signature of invoice hash)
  ecdsaPublicKey?: Buffer; // Tag 8 (Raw DER SPKI public key bytes)
  certificateSignature?: Buffer; // Tag 9 (CSID stamp signature bytes for simplified invoices)
};

export type DecodedTlvTag = {
  tag: number;
  length: number;
  value: Buffer;
  utf8: string;
};

/**
 * Encodes a single TLV entry `[tag: 1 byte][length: 1+ bytes][value]`.
 * ZATCA Phase 2 tags 1–7 are UTF-8 / Base64 strings; tags 8–9 are raw binary buffers.
 */
function encodeTlvTag(tag: number, value: string | Buffer): Buffer {
  const valueBytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  if (valueBytes.length > 255) {
    throw new Error(`ZATCA TLV tag ${tag} exceeds 255 bytes (${valueBytes.length} bytes)`);
  }
  const header = Buffer.allocUnsafe(2);
  header[0] = tag & 0xff;
  header[1] = valueBytes.length & 0xff;
  return Buffer.concat([header, valueBytes]);
}

/**
 * Builds a compliant ZATCA Phase 1 + Phase 2 binary TLV QR string:
 * concatenates raw binary TLV buffers for Tags 1–9 and Base64-encodes ONCE.
 */
export function buildZatcaPhase2QrCode(fields: ZatcaTlvFields): string {
  const parts: Buffer[] = [
    encodeTlvTag(1, fields.sellerName),
    encodeTlvTag(2, fields.sellerTrn),
    encodeTlvTag(3, fields.timestamp),
    encodeTlvTag(4, fields.invoiceTotal),
    encodeTlvTag(5, fields.vatTotal),
    encodeTlvTag(6, fields.invoiceHash),
  ];

  if (fields.ecdsaSignature) {
    parts.push(encodeTlvTag(7, fields.ecdsaSignature));
  }
  if (fields.ecdsaPublicKey && fields.ecdsaPublicKey.length > 0) {
    parts.push(encodeTlvTag(8, fields.ecdsaPublicKey));
  }
  if (fields.certificateSignature && fields.certificateSignature.length > 0) {
    parts.push(encodeTlvTag(9, fields.certificateSignature));
  }

  return Buffer.concat(parts).toString('base64');
}

/**
 * Decodes a Base64-encoded ZATCA TLV QR string back into structured tags for
 * verification and unit-test round-trip assertions.
 */
export function decodeZatcaTlvQrCode(qrBase64: string): DecodedTlvTag[] {
  const buf = Buffer.from(qrBase64, 'base64');
  const tags: DecodedTlvTag[] = [];
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 2 > buf.length) {
      throw new Error(`Truncated ZATCA TLV header at byte ${offset}`);
    }
    const tag = buf[offset];
    const length = buf[offset + 1];
    offset += 2;
    if (offset + length > buf.length) {
      throw new Error(`Truncated ZATCA TLV payload for tag ${tag} at byte ${offset}`);
    }
    const value = buf.subarray(offset, offset + length);
    tags.push({
      tag,
      length,
      value,
      utf8: value.toString('utf8'),
    });
    offset += length;
  }
  return tags;
}

/**
 * Computes the ZATCA Phase 2 canonical invoice hash per Fatoora XML Security Spec:
 * 1. Strips `<ext:UBLExtensions>...</ext:UBLExtensions>`, `<cac:Signature>...</cac:Signature>`,
 *    and `<cac:AdditionalDocumentReference>` whose `<cbc:ID>` is `QR`.
 * 2. Strips XML declaration and comments, normalizes CRLF → LF and inter-tag whitespace (C14N).
 * 3. Returns Base64(SHA-256(canonicalXml)).
 */
export function hashZatcaUblXml(xml: string): string {
  const stripped = xml
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<ext:UBLExtensions\b[\s\S]*?<\/ext:UBLExtensions>/g, '')
    .replace(/<cac:Signature\b[\s\S]*?<\/cac:Signature>/g, '')
    .replace(
      /<cac:AdditionalDocumentReference>\s*<cbc:ID>QR<\/cbc:ID>[\s\S]*?<\/cac:AdditionalDocumentReference>/g,
      ''
    )
    .replace(/\r\n/g, '\n')
    .replace(/>\s+</g, '><')
    .trim();

  return crypto.createHash('sha256').update(stripped, 'utf8').digest('base64');
}

function getInvoiceTypeCodeAndSubtype(type: CanonicalTaxInvoice['invoiceType']): {
  code: string;
  subtype: string;
} {
  switch (type) {
    case 'SIMPLIFIED':
      return { code: '388', subtype: '0200000' };
    case 'CREDIT_NOTE':
      return { code: '381', subtype: '0100000' };
    case 'DEBIT_NOTE':
      return { code: '383', subtype: '0100000' };
    case 'STANDARD':
    default:
      return { code: '388', subtype: '0100000' };
  }
}

function fmt2(value: number): string {
  return new Decimal(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function signDigestEcdsa(
  digestBase64: string,
  privateKeyPem: string
): { signatureBase64: string; publicKeyDer: Buffer } {
  const digestBytes = Buffer.from(digestBase64, 'base64');
  const signature = crypto.sign('sha256', digestBytes, {
    key: privateKeyPem,
  });
  const pubKey = crypto.createPublicKey(privateKeyPem);
  const publicKeyDer = pubKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return {
    signatureBase64: signature.toString('base64'),
    publicKeyDer,
  };
}

function buildUblExtensionsBlock(
  invoiceHash: string,
  signatureValue: string,
  signingTime: string,
  certificateBase64: string
): string {
  return `  <ext:UBLExtensions>
    <ext:UBLExtension>
      <ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI>
      <ext:ExtensionContent>
        <sig:UBLDocumentSignatures xmlns:sig="urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2" xmlns:sac="urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2" xmlns:sbc="urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2">
          <sac:SignatureInformation>
            <cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID>
            <sbc:ReferencedSignatureID>urn:oasis:names:specification:ubl:signature:Invoice</sbc:ReferencedSignatureID>
            <ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Id="signature">
              <ds:SignedInfo>
                <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2006/12/xml-c14n11"/>
                <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"/>
                <ds:Reference Id="invoiceSignedData" URI="">
                  <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
                  <ds:DigestValue>${escapeXml(invoiceHash)}</ds:DigestValue>
                </ds:Reference>
              </ds:SignedInfo>
              <ds:SignatureValue>${escapeXml(signatureValue)}</ds:SignatureValue>
              <ds:KeyInfo>
                <ds:X509Data>
                  <ds:X509Certificate>${escapeXml(certificateBase64)}</ds:X509Certificate>
                </ds:X509Data>
              </ds:KeyInfo>
              <ds:Object>
                <xades:QualifyingProperties xmlns:xades="http://uri.etsi.org/01903/v1.3.2#" Target="signature">
                  <xades:SignedProperties Id="xadesSignedProperties">
                    <xades:SignedSignatureProperties>
                      <xades:SigningTime>${escapeXml(signingTime)}</xades:SigningTime>
                    </xades:SignedSignatureProperties>
                  </xades:SignedProperties>
                </xades:QualifyingProperties>
              </ds:Object>
            </ds:Signature>
          </sac:SignatureInformation>
        </sig:UBLDocumentSignatures>
      </ext:ExtensionContent>
    </ext:UBLExtension>
  </ext:UBLExtensions>`;
}

/**
 * Builds the complete ZATCA Phase 2 UBL 2.1 XML document with deterministic UUID,
 * ICV, PIH, canonical XML hash, optional XAdES-BES ECDSA signature, and binary TLV QR.
 */
export function buildZatcaPhase2Payload(invoice: CanonicalTaxInvoice): {
  documentUuid: string;
  xml: string;
  invoiceHash: string;
  qrCode: string;
  previousHash: string;
} {
  const documentUuid = invoice.documentUuid ?? crypto.randomUUID();
  const icv = invoice.icv && invoice.icv > 0 ? Math.trunc(invoice.icv) : 1;
  const previousHash = invoice.previousHash?.trim() || ZATCA_GENESIS_PIH;
  const { code, subtype } = getInvoiceTypeCodeAndSubtype(invoice.invoiceType);
  const currency = invoice.currency || 'SAR';
  const timestamp = `${invoice.issueDate}T${invoice.issueTime}Z`;

  const lineItemsXml = invoice.lineItems
    .map((item, idx) => {
      const vatPct = normalizeRatePercent(item.vatRate);
      const taxCat = item.taxCategoryCode ?? (vatPct > 0 ? 'S' : 'Z');
      const lineTotalDec = new Decimal(item.lineTotal);
      const vatDec = new Decimal(item.vatAmount);
      const lineWithVat = lineTotalDec.plus(vatDec);

      return `  <cac:InvoiceLine>
    <cbc:ID>${idx + 1}</cbc:ID>
    <cbc:InvoicedQuantity unitCode="${escapeXml(item.unitCode ?? 'PCE')}">${item.quantity}</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="${escapeXml(currency)}">${fmt2(item.lineTotal)}</cbc:LineExtensionAmount>
    <cac:TaxTotal>
      <cbc:TaxAmount currencyID="${escapeXml(currency)}">${fmt2(item.vatAmount)}</cbc:TaxAmount>
      <cbc:RoundingAmount currencyID="${escapeXml(currency)}">${lineWithVat.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)}</cbc:RoundingAmount>
    </cac:TaxTotal>
    <cac:Item>
      <cbc:Name>${escapeXml(item.description)}</cbc:Name>
      <cac:ClassifiedTaxCategory>
        <cbc:ID>${taxCat}</cbc:ID>
        <cbc:Percent>${vatPct.toFixed(2)}</cbc:Percent>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="${escapeXml(currency)}">${fmt2(item.unitPrice)}</cbc:PriceAmount>
    </cac:Price>
  </cac:InvoiceLine>`;
    })
    .join('\n');

  const primaryVatPct =
    invoice.lineItems.length > 0
      ? normalizeRatePercent(invoice.lineItems[0].vatRate)
      : invoice.subtotal > 0
        ? new Decimal(invoice.vatTotal).div(invoice.subtotal).times(100).toNumber()
        : 15;
  const primaryTaxCat = primaryVatPct > 0 ? 'S' : 'Z';

  const sellerAddr = invoice.seller.address;
  const sellerAddressXml = sellerAddr
    ? `      <cac:PostalAddress>
        ${sellerAddr.street ? `<cbc:StreetName>${escapeXml(sellerAddr.street)}</cbc:StreetName>` : ''}
        ${sellerAddr.buildingNumber ? `<cbc:BuildingNumber>${escapeXml(sellerAddr.buildingNumber)}</cbc:BuildingNumber>` : ''}
        ${sellerAddr.city ? `<cbc:CityName>${escapeXml(sellerAddr.city)}</cbc:CityName>` : ''}
        ${sellerAddr.postalCode ? `<cbc:PostalZone>${escapeXml(sellerAddr.postalCode)}</cbc:PostalZone>` : ''}
        <cac:Country><cbc:IdentificationCode>${escapeXml(sellerAddr.countryCode ?? invoice.seller.countryCode ?? 'SA')}</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>`
    : `      <cac:PostalAddress>
        <cac:Country><cbc:IdentificationCode>${escapeXml(invoice.seller.countryCode || 'SA')}</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>`;

  const buildXmlWithParts = (extensionsXml: string, qrXml: string, signatureRefXml: string) => `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">
${extensionsXml}
  <cbc:ProfileID>reporting:1.0</cbc:ProfileID>
  <cbc:ID>${escapeXml(invoice.invoiceNumber)}</cbc:ID>
  <cbc:UUID>${escapeXml(documentUuid)}</cbc:UUID>
  <cbc:IssueDate>${escapeXml(invoice.issueDate)}</cbc:IssueDate>
  <cbc:IssueTime>${escapeXml(invoice.issueTime)}</cbc:IssueTime>
  <cbc:InvoiceTypeCode name="${subtype}">${code}</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>${escapeXml(currency)}</cbc:DocumentCurrencyCode>
  <cbc:TaxCurrencyCode>SAR</cbc:TaxCurrencyCode>
  <cac:AdditionalDocumentReference>
    <cbc:ID>ICV</cbc:ID>
    <cbc:UUID>${icv}</cbc:UUID>
  </cac:AdditionalDocumentReference>
  <cac:AdditionalDocumentReference>
    <cbc:ID>PIH</cbc:ID>
    <cac:Attachment>
      <cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${escapeXml(previousHash)}</cbc:EmbeddedDocumentBinaryObject>
    </cac:Attachment>
  </cac:AdditionalDocumentReference>
${qrXml}
${signatureRefXml}
  <cac:AccountingSupplierParty>
    <cac:Party>
      ${invoice.seller.commercialRegNo ? `<cac:PartyIdentification><cbc:ID schemeID="CRN">${escapeXml(invoice.seller.commercialRegNo)}</cbc:ID></cac:PartyIdentification>` : ''}
${sellerAddressXml}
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
      <cac:PostalAddress>
        <cac:Country><cbc:IdentificationCode>${escapeXml(invoice.buyer.countryCode ?? 'SA')}</cbc:IdentificationCode></cac:Country>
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
${lineItemsXml}
</Invoice>`;

  // Step 1: Build unsigned canonical XML and compute the real ZATCA XML digest.
  const unsignedXml = buildXmlWithParts('', '', '');
  const invoiceHash = hashZatcaUblXml(unsignedXml);

  // Step 2: Optional ECDSA cryptographic signature (Tags 7–9 + XAdES-BES block).
  const cfg = invoice.driverConfig ?? {};
  const privateKeyPem =
    typeof cfg.privateKeyPem === 'string' && cfg.privateKeyPem.includes('PRIVATE KEY')
      ? cfg.privateKeyPem
      : undefined;
  const certificateBase64 =
    typeof cfg.certificateBase64 === 'string' ? cfg.certificateBase64 : '';
  const certificateSignatureBase64 =
    typeof cfg.certificateSignatureBase64 === 'string'
      ? cfg.certificateSignatureBase64
      : undefined;

  let ecdsaSignature: string | undefined;
  let ecdsaPublicKey: Buffer | undefined;
  let extensionsXml = '';
  let signatureRefXml = '';

  if (privateKeyPem) {
    const signed = signDigestEcdsa(invoiceHash, privateKeyPem);
    ecdsaSignature = signed.signatureBase64;
    ecdsaPublicKey = signed.publicKeyDer;
    extensionsXml = buildUblExtensionsBlock(
      invoiceHash,
      ecdsaSignature,
      timestamp,
      certificateBase64
    );
    signatureRefXml = `  <cac:Signature>
    <cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID>
    <cbc:SignatureMethod>urn:oasis:names:specification:ubl:dsig:enveloped:xades</cbc:SignatureMethod>
  </cac:Signature>`;
  }

  // Step 3: Build binary TLV QR (Tags 1–6 always, Tags 7–9 when ECDSA/CSID present).
  const qrCode = buildZatcaPhase2QrCode({
    sellerName: invoice.seller.name,
    sellerTrn: invoice.seller.trn,
    timestamp,
    invoiceTotal: fmt2(invoice.total),
    vatTotal: fmt2(invoice.vatTotal),
    invoiceHash,
    ecdsaSignature,
    ecdsaPublicKey,
    certificateSignature: certificateSignatureBase64
      ? Buffer.from(certificateSignatureBase64, 'base64')
      : undefined,
  });

  const qrXml = `  <cac:AdditionalDocumentReference>
    <cbc:ID>QR</cbc:ID>
    <cac:Attachment>
      <cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${escapeXml(qrCode)}</cbc:EmbeddedDocumentBinaryObject>
    </cac:Attachment>
  </cac:AdditionalDocumentReference>`;

  const finalXml = buildXmlWithParts(extensionsXml, qrXml, signatureRefXml);

  return {
    documentUuid,
    xml: finalXml,
    invoiceHash,
    qrCode,
    previousHash,
  };
}

export class ZatcaSaV2Adapter implements TaxComplianceAdapter {
  readonly driver = 'ZATCA_SA_V2' as const;

  validate(invoice: CanonicalTaxInvoice): TaxComplianceValidationIssue[] {
    const issues: TaxComplianceValidationIssue[] = [];

    if (!invoice.seller.name?.trim()) {
      issues.push({
        code: 'ZATCA_SELLER_NAME_REQUIRED',
        field: 'seller.name',
        message: 'Seller legal name is required for ZATCA Phase 2.',
        severity: 'ERROR',
      });
    }

    if (!SAUDI_TRN_REGEX.test(invoice.seller.trn?.trim() ?? '')) {
      issues.push({
        code: 'ZATCA_INVALID_SELLER_TRN',
        field: 'seller.trn',
        message: 'Saudi VAT TRN must be 15 digits starting and ending with 3 (3XXXXXXXXXXXXX3).',
        severity: 'ERROR',
      });
    }

    if (
      invoice.invoiceType === 'STANDARD' &&
      invoice.buyer.trn &&
      !SAUDI_TRN_REGEX.test(invoice.buyer.trn.trim())
    ) {
      issues.push({
        code: 'ZATCA_INVALID_BUYER_TRN',
        field: 'buyer.trn',
        message: 'Buyer Saudi VAT TRN must be 15 digits starting and ending with 3.',
        severity: 'WARNING',
      });
    }

    if (!invoice.lineItems || invoice.lineItems.length === 0) {
      issues.push({
        code: 'ZATCA_EMPTY_LINES',
        field: 'lineItems',
        message: 'At least one invoice line item is required for ZATCA submission.',
        severity: 'ERROR',
      });
    }

    return issues;
  }

  buildPayload(invoice: CanonicalTaxInvoice) {
    const built = buildZatcaPhase2Payload(invoice);
    return {
      documentUuid: built.documentUuid,
      payload: built.xml,
      invoiceHash: built.invoiceHash,
      qrCode: built.qrCode,
      previousHash: built.previousHash,
      payloadFormat: 'UBL_XML' as const,
    };
  }

  async submit(invoice: CanonicalTaxInvoice): Promise<TaxClearanceResult> {
    const validation = this.validate(invoice);
    const blockingErrors = validation.filter((i) => i.severity === 'ERROR');
    const validationWarnings = validation
      .filter((i) => i.severity === 'WARNING')
      .map((i) => i.message);

    const built = this.buildPayload(invoice);

    if (blockingErrors.length > 0) {
      return {
        driver: this.driver,
        status: 'NOT_COMPLIANT',
        documentUuid: built.documentUuid,
        invoiceHash: built.invoiceHash,
        qrCode: built.qrCode,
        icv: invoice.icv ?? 1,
        previousHash: built.previousHash,
        payloadFormat: 'UBL_XML',
        warnings: validationWarnings,
        errors: blockingErrors.map((e) => e.message),
      };
    }

    const cfg = invoice.driverConfig ?? {};
    const zatcaUrl =
      (typeof cfg.apiUrl === 'string' && cfg.apiUrl) || process.env.ZATCA_API_URL;
    const zatcaClientId =
      (typeof cfg.clientId === 'string' && cfg.clientId) || process.env.ZATCA_CLIENT_ID;
    const zatcaClientSecret =
      (typeof cfg.clientSecret === 'string' && cfg.clientSecret) ||
      process.env.ZATCA_CLIENT_SECRET;

    if (!zatcaUrl || !zatcaClientId || !zatcaClientSecret) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(
          'ZATCA Phase 2 credentials not configured on LegalEntity or environment — cannot submit invoice in production'
        );
      }
      const isStandard = invoice.invoiceType !== 'SIMPLIFIED';
      return {
        driver: this.driver,
        status: isStandard ? 'CLEARED' : 'REPORTED',
        documentUuid: built.documentUuid,
        clearanceStatus: isStandard ? 'PASS' : undefined,
        reportingStatus: isStandard ? undefined : 'REPORTED',
        invoiceHash: built.invoiceHash,
        qrCode: built.qrCode,
        icv: invoice.icv ?? 1,
        previousHash: built.previousHash,
        signedPayload: built.payload,
        payloadFormat: 'UBL_XML',
        warnings: [
          ...validationWarnings,
          'ZATCA credentials not configured — simulated Phase 2 clearance (dev only)',
        ],
        errors: [],
        simulated: true,
      };
    }

    const encodedInvoice = Buffer.from(built.payload, 'utf8').toString('base64');
    const client = createHttpClient({
      baseURL: zatcaUrl,
      headers: {
        'Content-Type': 'application/json',
        'Accept-Version': 'V2',
        'Clearance-Status': invoice.invoiceType === 'SIMPLIFIED' ? '0' : '1',
        Authorization: `Basic ${Buffer.from(`${zatcaClientId}:${zatcaClientSecret}`).toString('base64')}`,
      },
      timeoutMs: 15_000,
      maxRetries: 3,
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
    });

    const endpoint =
      invoice.invoiceType === 'SIMPLIFIED'
        ? '/invoices/reporting/single'
        : '/invoices/clearance/single';

    let result: {
      clearanceStatus?: string;
      reportingStatus?: string;
      validationResults?: {
        warningMessages?: Array<{ message: string }>;
        errorMessages?: Array<{ message: string }>;
      };
      warnings?: Array<{ message: string }>;
      errors?: Array<{ message: string }>;
      clearedInvoice?: string;
    };

    try {
      result = await client.post<typeof result>(endpoint, {
        invoice: encodedInvoice,
        invoiceHash: built.invoiceHash,
        uuid: built.documentUuid, // Guaranteed identical to <cbc:UUID> inside the UBL XML
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        driver: this.driver,
        status: 'ERROR',
        documentUuid: built.documentUuid,
        invoiceHash: built.invoiceHash,
        qrCode: built.qrCode,
        icv: invoice.icv ?? 1,
        previousHash: built.previousHash,
        payloadFormat: 'UBL_XML',
        warnings: validationWarnings,
        errors: [`ZATCA Fatoora API error: ${message}`],
      };
    }

    const ok =
      result.clearanceStatus === 'PASS' ||
      result.clearanceStatus === 'CLEARED' ||
      result.reportingStatus === 'REPORTED';
    const outStatus = ok
      ? invoice.invoiceType === 'SIMPLIFIED'
        ? 'REPORTED'
        : 'CLEARED'
      : 'NOT_COMPLIANT';

    const apiWarnings = [
      ...(result.warnings ?? []),
      ...(result.validationResults?.warningMessages ?? []),
    ].map((w) => w.message);
    const apiErrors = [
      ...(result.errors ?? []),
      ...(result.validationResults?.errorMessages ?? []),
    ].map((e) => e.message);

    return {
      driver: this.driver,
      status: outStatus,
      documentUuid: built.documentUuid,
      clearanceStatus: result.clearanceStatus,
      reportingStatus: result.reportingStatus,
      invoiceHash: built.invoiceHash,
      qrCode: built.qrCode,
      icv: invoice.icv ?? 1,
      previousHash: built.previousHash,
      signedPayload: result.clearedInvoice
        ? Buffer.from(result.clearedInvoice, 'base64').toString('utf8')
        : built.payload,
      payloadFormat: 'UBL_XML',
      warnings: [...validationWarnings, ...apiWarnings],
      errors: apiErrors,
      simulated: false,
    };
  }
}
