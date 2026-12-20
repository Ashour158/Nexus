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
