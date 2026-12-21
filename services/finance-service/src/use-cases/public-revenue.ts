import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { EngineContext } from '@nexus/domain-core';
import { callInternalService, NexusError, NotFoundError, ValidationError } from '@nexus/service-utils';
import { RecordPaymentSchema } from '@nexus/validation';
import { checkBillingCurrency } from '../lib/settlement-engine.js';
import { evaluateOutbound } from '../lib/outbound-approval.js';
import type { FinancePrisma } from '../prisma.js';
import type { createInvoicesService } from '../services/invoices.service.js';
import type { createCommercialRecordsUseCase } from './commercial-records.use-case.js';

const send = z.object({ approvalRequestId: z.string().min(1).max(200) }).strict();
const capture = send.extend({
  amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/), reference: z.string().trim().min(1).max(200),
  method: RecordPaymentSchema.shape.method,
});
type Action = 'invoice.payment.capture' | 'quote.send';
interface Approval {
  id: string; tenantId: string; recordId: string; module: string; status: string;
  data: Record<string, unknown>;
  steps: { approverId: string; status: string; actionedAt: string | null }[];
}
function requireApproval(condition: unknown): asserts condition {
  if (!condition) throw new NexusError('APPROVAL_REQUIRED', 'A matching human approval is required', 403);
}

async function approval(ctx: EngineContext, action: Action, id: string, requestId: string) {
  const { tenantId, userId } = ctx.audit.actor;
  const query = new URLSearchParams({ module: action, recordId: id, limit: '1' });
  const response = await callInternalService<{ data: { data: Approval[] } }>({
    tenantId, service: 'approval-service', baseUrl: process.env.APPROVAL_SERVICE_URL ?? 'http://approval-service:3014',
    path: '/api/v1/internal/approval/requests?' + query.toString(),
  });
  // A superseding request, even a pending or rejected one, invalidates an older decision.
  const record = response.data.data[0];
  requireApproval(record && record.id === requestId && record.tenantId === tenantId && record.recordId === id &&
    record.module === action && record.status === 'APPROVED' && 'api-token:' + record.data.tokenId === userId);
  const step = record.steps.find(s => s.status === 'APPROVED' && s.approverId && s.actionedAt);
  requireApproval(step?.actionedAt && Number.isFinite(Date.parse(step.actionedAt)));
  return { data: record.data, grant: { approvedBy: step.approverId, approvedAt: new Date(step.actionedAt), scope: [action] } };
}

export async function publicSend(
  prisma: FinancePrisma, commercial: Pick<ReturnType<typeof createCommercialRecordsUseCase>, 'sendQuote'>,
  ctx: EngineContext, id: string, body: unknown,
) {
  const { tenantId, userId } = ctx.audit.actor;
  const input = send.safeParse(body);
  if (!input.success) throw new ValidationError('Approval request ID required');
  const { approvalRequestId } = input.data;
  const quote = await prisma.quote.findFirst({ where: { id, tenantId, archivedAt: null, supersededById: null } });
  if (!quote) throw new NotFoundError('Quote', id);
  const { data, grant } = await approval(ctx, 'quote.send', id, approvalRequestId);
  requireApproval(data.quoteVersion === quote.version && quote.approvalLevel >= quote.requiredApprovalLevel);
  const decision = evaluateOutbound({ tenantId, action: 'quote.send', entityId: id, documentStatus: quote.status,
    actor: { kind: 'API_TOKEN', userId }, approval: grant });
  requireApproval(decision.decision === 'PROCEED');
  const result = await commercial.sendQuote(ctx, id, {
    source: 'public-api', approvalRequestId, approvedQuoteVersion: quote.version,
    idempotencyKey: 'public-send:' + approvalRequestId,
  });
  return { id: result.id, quoteNumber: result.quoteNumber, status: result.status, sentAt: result.sentAt };
}

/** Capture a verified external payment in the receivables ledger. The public API
 * does not receive card details and does not claim to originate a bank charge. */
export async function publicCapture(
  prisma: FinancePrisma, invoices: Pick<ReturnType<typeof createInvoicesService>, 'recordPayment'>,
  ctx: EngineContext, id: string, body: unknown,
) {
  const { tenantId, userId } = ctx.audit.actor;
  const input = capture.safeParse(body);
  if (!input.success) throw new ValidationError('Invalid payment confirmation');
  const { approvalRequestId, amount, reference, currency, method } = input.data;
  checkBillingCurrency(currency);
  const value = new Decimal(amount);
  if (!value.gt(0)) throw new ValidationError('Payment must be positive');
  const invoice = await prisma.invoice.findFirst({ where: { tenantId, id } });
  if (!invoice) throw new NotFoundError('Invoice', id);
  const { grant, data } = await approval(ctx, 'invoice.payment.capture', id, approvalRequestId);
  requireApproval(currency === invoice.currency && data.currency === currency && data.reference === reference &&
    data.amount === value.toFixed(2) && data.method === method);
  // The existing approval and invoice DTOs use numbers at their boundaries.
  const decision = evaluateOutbound({ tenantId, action: 'invoice.payment.capture', entityId: id,
    actor: { kind: 'API_TOKEN', userId }, amount: value.toNumber(), approval: { ...grant, maxAmount: value.toNumber() } });
  requireApproval(decision.decision === 'PROCEED');
  const existing = await prisma.payment.findFirst({ where: { tenantId, invoiceId: id, reference } });
  if (existing && (existing.gateway !== 'PUBLIC_API' || existing.gatewayRef !== approvalRequestId ||
      !value.eq(existing.amount.toString()) || existing.currency !== currency || existing.method !== method ||
      existing.status !== 'COMPLETED')) throw new NexusError('REFERENCE_CONFLICT', 'Payment reference already in use', 409);
  const payment = existing ?? await invoices.recordPayment(tenantId, id, {
    amount: value.toNumber(), currency, method, reference, gateway: 'PUBLIC_API', gatewayRef: approvalRequestId,
    notes: 'Recorded by ' + userId + ' under approval ' + approvalRequestId,
  });
  return { id: payment.id, invoiceId: id, status: payment.status, amount: payment.amount.toString(), currency, reference };
}
