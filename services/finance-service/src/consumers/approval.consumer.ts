import { CREDIT_MODULE, handleCreditDecision } from '../use-cases/credit-approval.js';
import { NexusConsumer, TOPICS } from '@nexus/kafka';
import type { NexusProducer } from '@nexus/kafka';
import type { EngineContext } from '@nexus/domain-core';
import type { FinancePrisma } from '../prisma.js';
import { withEventTenant } from './tenant-binding.js';
import { CpqPricingEngine } from '../cpq/pricing-engine.js';
import { checkDiscountApproval } from '../lib/discount-approval.js';
import { createDiscountRequestsService } from '../services/discount-requests.service.js';
import { createQuotesService, quoteSnapshot } from '../services/quotes.service.js';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';

interface LoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

type ApprovalEventLike = {
  tenantId: string;
  payload: Record<string, unknown>;
};

function noOpProducer(): NexusProducer {
  return {
    publish: async () => undefined,
  } as unknown as NexusProducer;
}

function systemContext(event: ApprovalEventLike, actorId: string): EngineContext {
  return {
    audit: {
      actor: {
        userId: actorId,
        tenantId: event.tenantId,
        roles: ['SYSTEM'],
        permissions: ['*'],
      },
      requestId: String(event.payload.eventId ?? event.payload.approvalRequestId ?? event.payload.recordId ?? 'approval-callback'),
      correlationId: String(event.payload.correlationId ?? event.payload.eventId ?? event.payload.recordId ?? 'approval-callback'),
      source: 'system',
    },
    now: new Date(),
  };
}

export function commercialAuthority(prisma: FinancePrisma, producer: NexusProducer = noOpProducer()) {
  return createCommercialRecordsUseCase({
    prisma,
    producer,
    quotes: createQuotesService(prisma, producer),
    discountRequests: createDiscountRequestsService(prisma, producer),
    pricingEngine: new CpqPricingEngine(prisma),
    checkDiscountApproval,
  });
}

export async function handleApprovalApproved(
  prisma: FinancePrisma,
  log: LoggerLike,
  event: ApprovalEventLike,
  producer: NexusProducer = noOpProducer()
) {
  const payload = event.payload;
  const tenantId = event.tenantId;
  const module = String(payload.module ?? '');
  if (module === CREDIT_MODULE) return handleCreditDecision(prisma, tenantId, payload, true);
  const recordId = String(payload.recordId ?? '');
  const entityType = String(payload.entityType ?? '');
  const entityId = String(payload.entityId ?? '');

  if (module !== 'quote.discount_request' && module !== 'quote') {
    log.info({ module, entityType, entityId }, 'Approval event not for quote; ignoring');
    return;
  }
  const discountRequest = module === 'quote.discount_request' && recordId
    ? await prisma.discountRequest.findFirst({ where: { id: recordId, tenantId } })
    : null;
  if (module === 'quote.discount_request' && !discountRequest) return;
  const quoteId = discountRequest?.quoteId ?? recordId;
  const requestId = String(payload.requestId ?? payload.approvalRequestId ?? '');
  if (!requestId || !quoteId || (entityId && entityId !== quoteId)) return;

  const actorId = String(payload.approvedById ?? payload.actorId ?? 'approval-service');
  const authority = commercialAuthority(prisma, producer);
  const ctx = systemContext(event, actorId);
  const idempotencyKey = String(payload.eventId ?? requestId + '.approved');
  const correlationId = String(payload.correlationId ?? payload.eventId ?? (recordId || quoteId));
  const sourceEventId = String(payload.eventId ?? '');

  const updated = discountRequest
    ? (await authority.approveDiscountRequestFromApproval(ctx, discountRequest.id, {
        approvalRequestId: requestId,
        idempotencyKey,
        correlationId,
        sourceEventId,
        approvedById: actorId,
      })).quote
    : await authority.approveQuoteFromApproval(ctx, quoteId, {
        approvalRequestId: requestId,
        idempotencyKey,
        correlationId,
        sourceEventId,
        approvedById: actorId,
      });

  log.info(
    { quoteId, tenantId, newStatus: updated.status },
    'CPQ entity transitioned after approval completion'
  );
}

export async function handleApprovalRejected(
  prisma: FinancePrisma,
  log: LoggerLike,
  event: ApprovalEventLike,
  producer: NexusProducer = noOpProducer()
) {
  const payload = event.payload;
  const tenantId = event.tenantId;
  const module = String(payload.module ?? '');
  if (module === CREDIT_MODULE) return handleCreditDecision(prisma, tenantId, payload, false);
  const recordId = String(payload.recordId ?? '');
  const entityId = String(payload.entityId ?? '');

  if (module !== 'quote.discount_request' && module !== 'quote') return;
  const discountRequest = module === 'quote.discount_request' && recordId
    ? await prisma.discountRequest.findFirst({ where: { id: recordId, tenantId } })
    : null;
  if (module === 'quote.discount_request' && !discountRequest) return;
  const quoteId = discountRequest?.quoteId ?? recordId;
  const requestId = String(payload.requestId ?? payload.approvalRequestId ?? '');
  if (!requestId || !quoteId || (entityId && entityId !== quoteId)) return;
  const actorId = String(payload.rejectedById ?? payload.actorId ?? 'approval-service');
  const reason = String(payload.comment ?? payload.rejectionReason ?? 'Rejected by approval workflow');
  const authority = commercialAuthority(prisma, producer);
  const ctx = systemContext(event, actorId);
  const idempotencyKey = String(payload.eventId ?? requestId + '.rejected');
  const correlationId = String(payload.correlationId ?? payload.eventId ?? (recordId || quoteId));
  const sourceEventId = String(payload.eventId ?? '');

  const updated = discountRequest
    ? await authority.rejectDiscountRequestFromApproval(ctx, discountRequest.id, {
        approvalRequestId: requestId,
        idempotencyKey,
        correlationId,
        sourceEventId,
        rejectedById: actorId,
        rejectionReason: reason,
      })
    : await authority.rejectQuoteFromApproval(ctx, quoteId, {
        approvalRequestId: requestId,
        idempotencyKey,
        correlationId,
        sourceEventId,
        rejectedById: actorId,
        rejectionReason: reason,
      });

  log.info(
    { quoteId, tenantId, newStatus: updated.status },
    'CPQ entity rejected after approval rejection'
  );
}

/**
 * Listens to approval-service events and auto-transitions quotes
 * that were pending approval when the approval completes.
 */
export async function startApprovalConsumer(
  prisma: FinancePrisma,
  log: LoggerLike,
  producer: NexusProducer = noOpProducer()
): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('finance-service.approval');

  consumer.on('approval.request.cancelled', async event =>
    withEventTenant(event.tenantId, 'approval.request.cancelled', log, async () => {
      if (event.source !== 'approval-service') return;
      await releaseCancelledQuote(prisma, {tenantId:event.tenantId, payload:event.payload as Record<string,unknown>});
    })
  );

  consumer.on('approval.request.approved', async (event) =>
    withEventTenant(event.tenantId, 'approval.request.approved', log, () =>
      handleApprovalApproved(
        prisma,
        log,
        { tenantId: event.tenantId, payload: event.payload as Record<string, unknown> },
        producer
      )
    )
  );

  consumer.on('approval.request.rejected', async (event) =>
    withEventTenant(event.tenantId, 'approval.request.rejected', log, () =>
      handleApprovalRejected(
        prisma,
        log,
        { tenantId: event.tenantId, payload: event.payload as Record<string, unknown> },
        producer
      )
    )
  );

  await consumer.subscribe([TOPICS.WORKFLOWS]);
  await consumer.start();
  return consumer;
}

export async function releaseCancelledQuote(db:FinancePrisma, {tenantId,payload}:ApprovalEventLike) {
  const {module, recordId, requestId, actorId} = payload;
  if (!tenantId || typeof recordId !== 'string' || typeof requestId !== 'string' ||
      typeof actorId !== 'string' || (module !== 'quote' && module !== 'quote.discount_request')) return;
  await db.$transaction(async tx => {
    const discount = module === 'quote.discount_request' ? await tx.discountRequest.findFirst({
      where: {tenantId,id:recordId,status:'PENDING',approvalRequestId:requestId},
    }) : null;
    if (module !== 'quote' && !discount) return;
    const quote = await tx.quote.findFirst({ where: {tenantId,id:discount?.quoteId ?? recordId,status:'PENDING_APPROVAL'} });
    if (!quote) return;
    const snapshot = quote.pricingBreakdown as Record<string, unknown> | null;
    if (discount ? snapshot?.discountRequestId !== discount.id :
      snapshot?.approvalRequestId !== requestId || snapshot?.approvalVersion !== quote.version) return;
    if (discount) await tx.discountRequest.update({where:{tenantId,id:discount.id,status:'PENDING'},data:{status:'CANCELLED'}});
    const row = await tx.quote.update({
      where:{tenantId,id:quote.id,status:'PENDING_APPROVAL',version:quote.version},
      data:{status:'DRAFT',version:{increment:1},approvalRequired:true,approvalStatus:null,approvalLevel:0,
        approvedById:null,approvedAt:null,pricingBreakdown:{...snapshot,approvalRequestId:null,approvalVersion:null,
          approvedDecision:null,discountRequestId:null,cancelledRequestId:requestId}},
    });
    await tx.quoteRevision.create({data:{tenantId,quoteId:row.id,version:row.version,status:row.status,
      reason:'approval.cancelled',createdById:actorId,snapshot:quoteSnapshot(row)}});
  });
}
