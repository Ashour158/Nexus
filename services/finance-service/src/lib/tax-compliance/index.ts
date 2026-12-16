import crypto from 'node:crypto';
import type {
  CanonicalTaxInvoice,
  TaxClearanceResult,
  TaxComplianceAdapter,
  TaxComplianceDriverType,
} from './types.js';
import { ZatcaSaV2Adapter } from './zatca-sa-v2.adapter.js';
import { EtaEgV1Adapter } from './eta-eg-v1.adapter.js';
import { FtaAePeppolAdapter } from './fta-ae-peppol.adapter.js';

export * from './types.js';
export * from './zatca-sa-v2.adapter.js';
export * from './eta-eg-v1.adapter.js';
export * from './fta-ae-peppol.adapter.js';

class NoneTaxComplianceAdapter implements TaxComplianceAdapter {
  readonly driver = 'NONE' as const;

  validate() {
    return [];
  }

  buildPayload(invoice: CanonicalTaxInvoice) {
    const documentUuid = invoice.documentUuid ?? crypto.randomUUID();
    const payload = JSON.stringify({
      invoiceNumber: invoice.invoiceNumber,
      issueDate: invoice.issueDate,
      sellerTrn: invoice.seller.trn,
      currency: invoice.currency,
      total: invoice.total,
    });
    const invoiceHash = crypto.createHash('sha256').update(payload, 'utf8').digest('base64');
    return {
      documentUuid,
      payload,
      invoiceHash,
      payloadFormat: 'NONE' as const,
    };
  }

  async submit(invoice: CanonicalTaxInvoice): Promise<TaxClearanceResult> {
    const built = this.buildPayload(invoice);
    return {
      driver: 'NONE',
      status: 'SKIPPED',
      documentUuid: built.documentUuid,
      invoiceHash: built.invoiceHash,
      payloadFormat: 'NONE',
      warnings: ['Legal entity complianceDriver is NONE — no statutory clearance required.'],
      errors: [],
    };
  }
}

const ADAPTER_REGISTRY: Record<TaxComplianceDriverType, TaxComplianceAdapter> = {
  NONE: new NoneTaxComplianceAdapter(),
  ZATCA_SA_V2: new ZatcaSaV2Adapter(),
  ETA_EG_V1: new EtaEgV1Adapter(),
  FTA_AE_PEPPOL: new FtaAePeppolAdapter(),
};

export function getTaxComplianceAdapter(
  driver: TaxComplianceDriverType | string | null | undefined
): TaxComplianceAdapter {
  if (driver && driver in ADAPTER_REGISTRY) {
    return ADAPTER_REGISTRY[driver as TaxComplianceDriverType];
  }
  return ADAPTER_REGISTRY.NONE;
}
