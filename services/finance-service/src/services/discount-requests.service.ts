import { customerLabel } from './commercial-labels.js';
import { approvalLines, discountLines, proposedDiscount } from './quote-pricing.js';
import { precision } from '../lib/settlement-engine.js';
import { TOPICS, type NexusProducer } from '@nexus/kafka';
import { BusinessRuleError, NotFoundError, callInternalService } from '@nexus/service-utils';
import { toPaginatedResult, type PaginatedResult } from '@nexus/shared-types';
import type {
  CreateDiscountRequestInput,
  DiscountRequestListQuery,
} from '@nexus/validation';
import {
  Prisma,
  type DiscountRequest,
} from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';

const DISCOUNT_REASON_LABELS: Record<string, string> = {
  COMPETITIVE_MATCH: 'Competitive match',
  STRATEGIC_ACCOUNT: 'Strategic account',
  VOLUME_COMMITMENT: 'Volume commitment',
  MULTI_YEAR_COMMITMENT: 'Multi-year commitment',
  NEW_LOGO_ACQUISITION: 'New logo acquisition',
  RENEWAL_SAVE: 'Renewal save',
  EXECUTIVE_EXCEPTION: 'Executive exception',
  MARKET_ENTRY: 'Market entry',
  BUNDLE_NEGOTIATION: 'Bundle negotiation',
  PAYMENT_TERMS_TRADEOFF: 'Payment terms trade-off',
};

type DiscountRequestFilters = Omit<
  DiscountRequestListQuery,
  'page' | 'limit' | 'sortBy' | 'sortDir' | 'cursor'
>;

export async function createApprovalRequest(input: {
  tenantId: string;
  discountRequestId: string;
  quoteId: string;
  requestedById: string;
  data: Record<string, unknown>;
}): Promise<string | undefined> {
  // The internal surface, with the service token. The end-user route this used
  // to call requires a JWT, so every call was 401'd and `if (!res.ok) return
  // undefined` stored a discount request with no approval behind it - a request
  // nobody could ever approve.
  try {
    const body = await callInternalService<{ data?: { id?: string } }>({
      service: 'approval-service',
      baseUrl: process.env.APPROVAL_SERVICE_URL ?? 'http://localhost:3014',
      path: '/api/v1/internal/approval/requests',
      method: 'POST',
      tenantId: input.tenantId,
      body: {
        module: 'quote.discount_request',
        recordId: input.discountRequestId,
        requestedBy: input.requestedById,
        data: {
          ...input.data,
          entityType: 'quote',
          entityId: input.quoteId,
          discountRequestId: input.discountRequestId,
        },
      },
      timeoutMs: 5000,
    });
    const id = body?.data?.id;
    if (!id) throw new Error('approval-service accepted the request but returned no request id');
    return id;
  } catch (err) {
    // Logged at error with the ids and the cause, because the alternative is a
    // discount request that looks submitted and has nothing to approve.
    // eslint-disable-next-line no-console
    console.error(
      JSON.stringify({
        level: 'error',
        service: 'finance-service',
        component: 'discount-requests.service',
        message: 'discount request created without an approval request',
        tenantId: input.tenantId,
        discountRequestId: input.discountRequestId,
        quoteId: input.quoteId,
        cause: err instanceof Error ? err.message : String(err),
      })
    );
    return undefined;
  }
}

function toDecimal(value: number): Prisma.Decimal {
  return new Prisma.Decimal(value);
}

export function createDiscountRequestsService(
  prisma: FinancePrisma,
  producer: NexusProducer
) {
  async function loadQuote(tenantId: string, quoteId: string) {
    const quote = await prisma.quote.findFirst({ where: { id: quoteId, tenantId } });
    if (!quote) throw new NotFoundError('Quote', quoteId);
    return quote;
  }

  return {
    reasonOptions() {
      return Object.entries(DISCOUNT_REASON_LABELS).map(([code, label]) => ({
        code,
        label,
      }));
    },

    async listDiscountRequests(
      tenantId: string,
      filters: DiscountRequestFilters & { owners?: string[] },
      pagination: { page: number; limit: number; sortDir: 'asc' | 'desc' }
    ): Promise<PaginatedResult<DiscountRequest>> {
      const where: Prisma.DiscountRequestWhereInput = {
        tenantId,
        quoteId: filters.quoteId,
        ...(filters.owners && { quote: { tenantId, ownerId: { in: filters.owners } } }),
        requestedById: filters.requestedById,
        status: filters.status,
      };
      const [total, rows] = await Promise.all([
        prisma.discountRequest.count({ where }),
        prisma.discountRequest.findMany({
          where,
          skip: (pagination.page - 1) * pagination.limit,
          take: pagination.limit,
          orderBy: [{ createdAt: pagination.sortDir }, { id: pagination.sortDir }],
          include: { quote: { select: { quoteNumber: true, currency: true } } },
        }),
      ]);
      return toPaginatedResult(rows, total, pagination.page, pagination.limit);
    },

    async createDiscountRequest(
      tenantId: string,
      data: CreateDiscountRequestInput,
      fallbackRequesterId: string
    ): Promise<DiscountRequest> {
      const quote = await loadQuote(tenantId, data.quoteId);
      if (!['DRAFT', 'PENDING_APPROVAL'].includes(quote.status)) {
        throw new BusinessRuleError(
          `Cannot request discount for quote in status ${quote.status}`
        );
      }
      if (quote.subtotal.lte(0)) {
        throw new BusinessRuleError('Discount request requires a positive quote subtotal');
      }
      const customFields = data.customFields && typeof data.customFields === 'object'
        ? data.customFields as Record<string, unknown>
        : {};
      // Routing is chosen by the approval service, never by the requester.
      const fields = {...customFields};
      delete fields.approverHierarchy;
      const requestedById = fallbackRequesterId;
      if (data.quoteRevisionId && !await prisma.quoteRevision.findFirst({
        where: { id: data.quoteRevisionId, tenantId, quoteId: quote.id, version: quote.version },
      })) throw new BusinessRuleError('Discount request must reference the current quote revision.');
      const proposal = proposedDiscount(quote, data.requestedDiscountPercent);
      const currentPercent = quote.discountAmount.times(100).div(quote.subtotal).toNumber();
      if (!proposal.increasesDiscount) {
        throw new BusinessRuleError(
          'Requested discount must be greater than the current quote discount'
        );
      }

      const pending = await prisma.discountRequest.findFirst({
        where: { tenantId, quoteId: quote.id, status: 'PENDING' },
      });
      if (pending) {
        if (!pending.approvalRequestId) throw new BusinessRuleError('A prior discount request has no reviewer. Ask an administrator to reconcile it before retrying.');
        return pending;
      }

      const reasonLabel =
        DISCOUNT_REASON_LABELS[data.reasonCode] ?? data.reasonCode;

      // Preview the same allocation and line tax used when the decision is
      // applied. Keep the current quote untouched until approval.
      const preview = discountLines(quote, proposal.discountAmount.toString());
      const requestedDiscountAmount = new Prisma.Decimal(preview.discountAmount);
      const customerName = await customerLabel(tenantId, quote.accountId);
      const withApproval = await prisma.$transaction(async (tx) => {
        const request = await tx.discountRequest.create({
          data: {
            tenantId,
            quoteId: quote.id,
            requestedById,
            status: 'PENDING',
            reasonCode: data.reasonCode,
            reasonLabel,
            reasonNotes: data.reasonNotes ?? null,
            currentDiscountPercent: toDecimal(currentPercent),
            requestedDiscountPercent: toDecimal(data.requestedDiscountPercent),
            requestedDiscountAmount,
            winningProbabilityIfApproved: data.winningProbabilityIfApproved,
            businessImpact: data.businessImpact ?? null,
            competitorName: data.competitorName ?? null,
            expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
            customFields: { ...fields, quoteRevisionId: data.quoteRevisionId } as Prisma.InputJsonValue,
          },
        });
        await tx.quote.update({
          where: { id: quote.id, tenantId, status: quote.status, version: quote.version },
          data: {
            status: 'PENDING_APPROVAL',
            approvalRequired: true,
            approvalStatus: 'PENDING',
            pricingBreakdown: {
              ...(quote.pricingBreakdown as Record<string, unknown>),
              approvalRequestId: null, approvalVersion: null,
              discountRequestId: request.id,
              requestedDiscountPercent: data.requestedDiscountPercent,
              discountReasonCode: data.reasonCode,
              winningProbabilityIfApproved: data.winningProbabilityIfApproved,
            } as Prisma.InputJsonValue,
            // This request references the current priced revision. Only applying it advances the version.
          },
        });
        const approvalRequestId = await createApprovalRequest({
          tenantId,
          discountRequestId: request.id,
          quoteId: quote.id,
          requestedById,
          data: {
            quoteId: quote.id,
            customerName, reviewLines: approvalLines(preview.lines), currentTaxAmount: quote.taxAmount?.toString(),
            taxAmount: preview.taxAmount, total: preview.total,
            quoteNumber: quote.quoteNumber, quoteVersion: quote.version, ownerId: quote.ownerId,
            accountId: quote.accountId,
            contactId: quote.contactId,
            dealId: quote.dealId,
            currency: quote.currency,
            subtotal: quote.subtotal.toFixed(precision(quote.currency)),
            currentDiscountPercent: currentPercent,
            discountPercent: data.requestedDiscountPercent,
            discountAmount: preview.discountAmount,
            reason: data.reasonNotes ?? reasonLabel,
            amount: preview.net.toNumber(),
            amountExact: preview.net.toFixed(precision(quote.currency)),
            requestedDiscountPercent: data.requestedDiscountPercent,
            requestedDiscountAmount: preview.discountAmount,
            reasonCode: data.reasonCode,
            reasonLabel,
            reasonNotes: data.reasonNotes,
            winningProbabilityIfApproved: data.winningProbabilityIfApproved,
            businessImpact: data.businessImpact,
            competitorName: data.competitorName,
          },
        });

        if (!approvalRequestId) {
          throw new BusinessRuleError('Could not route this discount. Ask an administrator to check the active discount policy and eligible sales manager, then retry.');
        }
        return tx.discountRequest.update({where:{id:request.id,tenantId},data:{approvalRequestId}});
      }, {timeout:10000});

      await producer
        .publish(TOPICS.QUOTES, {
          type: 'quote.discount_request.created',
          tenantId,
          payload: {
            discountRequestId: withApproval.id,
            approvalRequestId: withApproval.approvalRequestId,
            quoteId: quote.id,
            accountId: quote.accountId,
            contactId: quote.contactId,
            dealId: quote.dealId,
            requestedDiscountPercent: data.requestedDiscountPercent,
            reasonCode: data.reasonCode,
            winningProbabilityIfApproved: data.winningProbabilityIfApproved,
          },
        })
        .catch(() => undefined);

      return withApproval;
    },
  };
}

export type DiscountRequestsService = ReturnType<typeof createDiscountRequestsService>;
