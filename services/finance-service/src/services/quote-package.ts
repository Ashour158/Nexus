import { precision } from '../lib/settlement-engine.js';
import { createHash } from 'node:crypto';
import { callInternalService } from '@nexus/service-utils';
import type { Quote, QuoteDocument } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { check } from '../lib/settlement-engine.js';
import { fields } from './quote-pricing.js';

export function packageEvidence(quote: Quote, document: QuoteDocument, version: number) {
  const rendered = fields(document.renderData);
  check(quote.contactId && rendered.contactId === quote.contactId && rendered.quoteVersion === version &&
    rendered.amount === quote.total.toFixed(precision(quote.currency)) && rendered.currency === quote.currency &&
    document.contentBase64 && document.checksum === rendered.checksum &&
    createHash('sha256').update(Buffer.from(document.contentBase64, 'base64')).digest('hex') === document.checksum,
    'Render the current quote for the selected buyer before release.');
  return { documentId: document.id, checksum: document.checksum, quoteVersion: version,
    contactId: quote.contactId, amount: quote.total.toFixed(precision(quote.currency)), currency: quote.currency };
}

export async function deliveredPackage(db: FinancePrisma, tenantId: string, quote: Quote) {
  const sent = fields(fields(quote.customFields).deliveryPackage);
  // SENT and VIEWED each increment the version, with no changes to terms.
  const version = quote.version - (quote.status === 'VIEWED' ? 2 : 1);
  check(typeof sent.documentId === 'string' && sent.quoteVersion === version,
    'The delivered quote revision is missing or superseded.');
  const document = await db.quoteDocument.findFirst({ where: {
    id: sent.documentId, quoteId: quote.id, tenantId, status: 'RENDERED',
  } });
  check(document, 'The delivered document is unavailable.');
  return packageEvidence(quote, document, version);
}

export async function verifyRecipient(tenantId: string, quote: Quote, email: string) {
  const { data } = await callInternalService<{ data?: { id: string; accountId: string; email?: string } }>({
    service: 'crm-service', tenantId, baseUrl: process.env.CRM_SERVICE_URL ?? 'http://localhost:3001',
    path: '/api/v1/internal/contacts/' + encodeURIComponent(quote.contactId ?? ''), timeoutMs: 2500,
  });
  check(data && data.id === quote.contactId && data.accountId === quote.accountId &&
    data.email?.trim().toLowerCase() === email.trim().toLowerCase(),
    'The signer must match the active buyer and email on this account.');
}
