import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ZATCA_GENESIS_PIH,
  ZatcaSaV2Adapter,
  EtaEgV1Adapter,
  FtaAePeppolAdapter,
  buildEtaEgyptDocument,
  buildPintAeUblXml,
  buildZatcaPhase2Payload,
  buildZatcaPhase2QrCode,
  decodeZatcaTlvQrCode,
  getTaxComplianceAdapter,
  hashZatcaUblXml,
  type CanonicalTaxInvoice,
} from '../index.js';

function makeBaseInvoice(overrides: Partial<CanonicalTaxInvoice> = {}): CanonicalTaxInvoice {
  return {
    invoiceId: 'inv_001',
    tenantId: 'tenant_demo',
    invoiceNumber: 'INV-KSA-2026-000001',
    documentUuid: '11111111-2222-4333-8444-555555555555',
    issueDate: '2026-12-16',
    issueTime: '14:30:00',
    invoiceType: 'STANDARD',
    currency: 'SAR',
    seller: {
      legalEntityId: 'le_ksa_1',
      name: 'Nexus KSA LLC',
      trn: '310122393500003',
      commercialRegNo: '1010123456',
      countryCode: 'SA',
      address: {
        street: 'King Fahd Rd',
        buildingNumber: '1234',
        city: 'Riyadh',
        postalCode: '12211',
        countryCode: 'SA',
      },
    },
    buyer: {
      name: 'Al-Majd Trading Co',
      trn: '300000000000003',
      type: 'B',
      countryCode: 'SA',
    },
    lineItems: [
      {
        description: 'Enterprise CRM Subscription',
        sku: 'CRM-ENT-1Y',
        quantity: 2,
        unitPrice: 1000,
        vatRate: 0.15,
        vatAmount: 300,
        lineTotal: 2000,
      },
    ],
    subtotal: 2000,
    vatTotal: 300,
    total: 2300,
    icv: 1,
    ...overrides,
  };
}

describe('ZATCA Phase 2 adapter (ZATCA_SA_V2)', () => {
  it('encodes binary TLV QR in a single Base64 pass and round-trips tags 1–9', () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const certStamp = Buffer.from('mock-csid-stamp-bytes', 'utf8');

    const built = buildZatcaPhase2Payload(
      makeBaseInvoice({
        driverConfig: {
          privateKeyPem,
          certificateBase64: Buffer.from('MOCK-X509-CERT').toString('base64'),
          certificateSignatureBase64: certStamp.toString('base64'),
        },
      })
    );

    const decoded = decodeZatcaTlvQrCode(built.qrCode);
    expect(decoded.map((t) => t.tag)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(decoded[0]?.utf8).toBe('Nexus KSA LLC');
    expect(decoded[1]?.utf8).toBe('310122393500003');
    expect(decoded[2]?.utf8).toBe('2026-12-16T14:30:00Z');
    expect(decoded[3]?.utf8).toBe('2300.00');
    expect(decoded[4]?.utf8).toBe('300.00');
    expect(decoded[5]?.utf8).toBe(built.invoiceHash);
    expect(decoded[6]?.utf8.length).toBeGreaterThan(20); // ECDSA sig Base64
    expect(decoded[7]?.value.length).toBeGreaterThan(40); // Raw DER SPKI public key
    expect(decoded[8]?.value.equals(certStamp)).toBe(true);
  });

  it('produces identical canonical XML hash before and after embedding UBLExtensions, Signature, and QR', () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const built = buildZatcaPhase2Payload(
      makeBaseInvoice({
        driverConfig: { privateKeyPem },
      })
    );

    // Re-hashing the final signed XML must match the embedded DigestValue and QR Tag 6
    expect(hashZatcaUblXml(built.xml)).toBe(built.invoiceHash);
    expect(built.xml).toContain(`<ds:DigestValue>${built.invoiceHash}</ds:DigestValue>`);
    expect(built.xml).toContain('<cbc:ID>ICV</cbc:ID>');
    expect(built.xml).toContain(`<cbc:UUID>1</cbc:UUID>`);
    expect(built.xml).toContain(ZATCA_GENESIS_PIH);
  });

  it('uses the exact same documentUuid in XML <cbc:UUID> and returned clearance result', async () => {
    const adapter = new ZatcaSaV2Adapter();
    const inv = makeBaseInvoice({ documentUuid: undefined });
    const res = await adapter.submit(inv);

    expect(res.status).toBe('CLEARED');
    expect(res.documentUuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(res.signedPayload).toContain(`<cbc:UUID>${res.documentUuid}</cbc:UUID>`);
    expect(res.previousHash).toBe(ZATCA_GENESIS_PIH);
  });

  it('rejects invalid Saudi TRN before submitting', async () => {
    const adapter = new ZatcaSaV2Adapter();
    const res = await adapter.submit(
      makeBaseInvoice({
        seller: {
          name: 'Bad TRN Co',
          trn: '000000000000000',
          countryCode: 'SA',
        },
      })
    );
    expect(res.status).toBe('NOT_COMPLIANT');
    expect(res.errors[0]).toContain('15 digits');
  });

  it('chains PIH from previous invoice hash on ICV > 1', () => {
    const first = buildZatcaPhase2Payload(makeBaseInvoice({ icv: 1 }));
    const second = buildZatcaPhase2Payload(
      makeBaseInvoice({
        invoiceNumber: 'INV-KSA-2026-000002',
        icv: 2,
        previousHash: first.invoiceHash,
      })
    );
    expect(second.previousHash).toBe(first.invoiceHash);
    expect(second.xml).toContain(first.invoiceHash);
    expect(second.invoiceHash).not.toBe(first.invoiceHash);
  });

  it('throws if a single TLV tag exceeds 255 bytes', () => {
    expect(() =>
      buildZatcaPhase2QrCode({
        sellerName: 'A'.repeat(260),
        sellerTrn: '310122393500003',
        timestamp: '2026-12-16T14:30:00Z',
        invoiceTotal: '100.00',
        vatTotal: '15.00',
        invoiceHash: 'abc',
      })
    ).toThrow(/exceeds 255 bytes/);
  });
});

describe('Egypt ETA v1.0 adapter (ETA_EG_V1)', () => {
  it('builds canonical ETA JSON v1.0 with T1 VAT and T4 WHT', async () => {
    const adapter = new EtaEgV1Adapter();
    const inv = makeBaseInvoice({
      invoiceNumber: 'INV-EGY-2026-000001',
      currency: 'EGP',
      seller: {
        name: 'Nexus Egypt S.A.E.',
        trn: '123456789',
        countryCode: 'EG',
        activityCode: '6201',
      },
      buyer: {
        name: 'Cairo Enterprise Ltd',
        trn: '987654321',
        type: 'B',
        countryCode: 'EG',
      },
      lineItems: [
        {
          description: 'Implementation Services',
          sku: 'SVC-IMP',
          quantity: 1,
          unitPrice: 10000,
          vatRate: 0.14,
          vatAmount: 1400,
          whtRate: 0.03,
          whtAmount: 300,
          lineTotal: 10000,
        },
      ],
      subtotal: 10000,
      vatTotal: 1400,
      whtTotal: 300,
      total: 11100,
    });

    const built = buildEtaEgyptDocument(inv);
    expect(built.document.documentTypeVersion).toBe('1.0');
    expect(built.document.documentType).toBe('I');
    expect(built.document.netAmount).toBe(10000);
    expect(built.document.totalAmount).toBe(11100);
    expect(built.document.taxTotals).toEqual([
      { taxType: 'T1', amount: 1400 },
      { taxType: 'T4', amount: 300 },
    ]);

    const res = await adapter.submit(inv);
    expect(res.status).toBe('SUBMITTED');
    expect(res.payloadFormat).toBe('ETA_JSON');
  });

  it('rejects non-9-digit Egyptian TRN', async () => {
    const adapter = new EtaEgV1Adapter();
    const res = await adapter.submit(
      makeBaseInvoice({
        seller: { name: 'Bad Egypt Co', trn: '12345', countryCode: 'EG' },
      })
    );
    expect(res.status).toBe('NOT_COMPLIANT');
    expect(res.errors[0]).toContain('9 digits');
  });
});

describe('UAE FTA Peppol PINT AE adapter (FTA_AE_PEPPOL)', () => {
  it('generates PINT AE UBL 2.1 XML with customization ID and 15-digit TRN', async () => {
    const adapter = new FtaAePeppolAdapter();
    const inv = makeBaseInvoice({
      invoiceNumber: 'INV-UAE-2026-000001',
      currency: 'AED',
      seller: {
        name: 'Nexus MENA FZ-LLC',
        trn: '100456789012345',
        countryCode: 'AE',
      },
      buyer: {
        name: 'Dubai Holdings LLC',
        trn: '100999888777666',
        countryCode: 'AE',
      },
      lineItems: [
        {
          description: 'Annual Platform License',
          quantity: 1,
          unitPrice: 5000,
          vatRate: 0.05,
          vatAmount: 250,
          lineTotal: 5000,
        },
      ],
      subtotal: 5000,
      vatTotal: 250,
      total: 5250,
    });

    const built = buildPintAeUblXml(inv);
    expect(built.xml).toContain('urn:peppol:pint:billing-1@ae-1');
    expect(built.xml).toContain('<cbc:EndpointID schemeID="0235">100456789012345</cbc:EndpointID>');

    const res = await adapter.submit(inv);
    expect(res.status).toBe('REPORTED');
    expect(res.driver).toBe('FTA_AE_PEPPOL');
  });

  it('resolves all registered drivers from registry', () => {
    expect(getTaxComplianceAdapter('ZATCA_SA_V2').driver).toBe('ZATCA_SA_V2');
    expect(getTaxComplianceAdapter('ETA_EG_V1').driver).toBe('ETA_EG_V1');
    expect(getTaxComplianceAdapter('FTA_AE_PEPPOL').driver).toBe('FTA_AE_PEPPOL');
    expect(getTaxComplianceAdapter('NONE').driver).toBe('NONE');
    expect(getTaxComplianceAdapter(undefined).driver).toBe('NONE');
  });
});
