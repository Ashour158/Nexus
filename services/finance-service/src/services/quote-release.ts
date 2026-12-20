import type { Quote } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { checkDocumentCurrency, check } from '../lib/settlement-engine.js';
import { currentPolicy, fields } from './quote-pricing.js';
import { BusinessRuleError } from '@nexus/service-utils';

/** Imported quotes can have a sendable status while a required approval is still pending. */
export function assertQuoteRelease(
  quote: {
    approvalRequired: boolean;
    approvalStatus: string | null;
    expiresAt: Date | null;
    validUntil: Date | null;
  },
  at: Date,
) {
  if (quote.approvalRequired && quote.approvalStatus !== 'APPROVED') {
    throw new BusinessRuleError('Quote requires approval before it can be sent, accepted or converted');
  }
  if ([quote.expiresAt, quote.validUntil].some(date => date && date <= at)) {
    throw new BusinessRuleError('Expired quotes cannot be sent, accepted or converted');
  }
}

export async function verifyQuoteRelease(db: FinancePrisma, tenantId: string, quote: Quote, at: Date) {
  assertQuoteRelease(quote, at);
  checkDocumentCurrency(quote.currency);
  check(!quote.archivedAt && !quote.supersededById, 'Quote has been archived or superseded.');
  const policy = await currentPolicy(db, tenantId, quote);
  const info = fields(quote.pricingBreakdown);
  if (quote.approvalRequired || policy.level > 0) {
    const decision = fields(info.approvedDecision);
    check(quote.approvalStatus === 'APPROVED' && info.policyVersion === policy.policyVersion &&
      quote.approvalLevel >= Math.max(1, policy.level) && decision.requestId &&
      decision.requestId === info.approvalRequestId && decision.version === info.approvalVersion &&
      decision.approvedById && decision.approvedById !== quote.ownerId,
      'Current approval policy requires a new independent decision before release.');
  }
}
