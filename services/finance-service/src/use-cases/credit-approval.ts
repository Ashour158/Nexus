import { callInternalService, NexusError, NotFoundError } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';
import { auditCredit, lockCredit } from './credit-ledger.js';

export const CREDIT_MODULE = 'finance.credit_hold';
const path = '/api/v1/internal/approval/requests';

/**
 * Dispatch after the commercial transaction has committed. Serialize retries
 * per hold and reconcile an earlier response lost in transit before POSTing.
 * An unbound open hold remains visible and blocked for a manager to retry.
 */
export async function dispatchCreditHold(prisma: FinancePrisma, tenantId: string, id: string): Promise<string | null> {
  const options = {
    service: 'approval-service', baseUrl: process.env.APPROVAL_SERVICE_URL ?? 'http://localhost:3014',
    tenantId, path, timeoutMs: 1800,
  };
  try {
    return await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'credit-dispatch:' + tenantId + ':' + id}, 0))`;
      const hold = await tx.creditHoldRecord.findFirst({ where: { tenantId, id, status: 'OPEN' } });
      if (!hold || hold.approvalRequestId) return hold?.approvalRequestId ?? null;
      const prior = await callInternalService<{ data: { data: { id: string }[] } }>({
        ...options, query: { module: CREDIT_MODULE, recordId: id, limit: 1 },
      });
      const requestId = prior.data.data[0]?.id ?? (await callInternalService<{ data: { id: string } }>({
        ...options, method: 'POST', body: {
          module: CREDIT_MODULE, recordId: id, requestedBy: hold.requestedBy ?? 'system',
          data: {
            entityType: 'credit_hold', entityId: id, accountId: hold.accountId,
            reason: hold.reason, exposureSnapshot: hold.exposureSnapshot,
          },
        },
      })).data.id;
      if (!requestId) throw new Error('Approval service did not return a request ID');
      await tx.creditHoldRecord.update({ where: { id, tenantId }, data: { approvalRequestId: requestId } });
      return requestId;
    });
  } catch (error) {
    console.error('Credit hold pending dispatch', { tenantId, id, error: error instanceof Error ? error.name : 'unknown' });
    return null;
  }
}

export interface Decision {
  action: 'APPROVED_OVERRIDE' | 'RELEASED' | 'REJECTED';
  reason: string;
  overrideUntil?: string;
  approvalRequestId?: string;
}

export async function resolveCreditHold(
  prisma: FinancePrisma, tenantId: string, id: string, actorId: string, decision: Decision,
) {
  return prisma.$transaction(async tx => {
    const hold = await tx.creditHoldRecord.findFirst({ where: { id, tenantId } });
    if (!hold) throw new NotFoundError('Credit hold', id);
    await lockCredit(tx, tenantId, hold.accountId);
    const current = await tx.creditHoldRecord.findFirstOrThrow({ where: { id, tenantId } });
    if (decision.approvalRequestId && current.approvalRequestId !== decision.approvalRequestId) {
      throw new NexusError('CREDIT_APPROVAL_MISMATCH', 'Approval request does not match this hold.', 409);
    }
    if (current.status !== 'OPEN') {
      if (decision.approvalRequestId || current.status === decision.action) return current;
      throw new NexusError('CREDIT_ALREADY_RESOLVED', 'This hold was already resolved.', 409);
    }
    if (current.requestedBy === actorId) {
      throw new NexusError('CREDIT_SELF_APPROVAL', 'A different finance manager must release this hold.', 403);
    }
    const now = new Date();
    const until = decision.overrideUntil ? new Date(decision.overrideUntil) : null;
    if (decision.action === 'APPROVED_OVERRIDE' &&
      (!until || !Number.isFinite(until.getTime()) || until <= now || until.getTime() > now.getTime() + 30 * 86400000)) {
      throw new NexusError('CREDIT_OVERRIDE_WINDOW', 'Choose an override expiry within 30 days.', 422);
    }
    const updated = await tx.creditHoldRecord.update({
      where: { id, tenantId }, data: {
        status: decision.action, resolutionNote: decision.reason, resolvedBy: actorId, resolvedAt: now,
      },
    });
    const outstanding = await tx.creditHoldRecord.count({
      where: { tenantId, accountId: hold.accountId, status: 'OPEN' },
    });
    const next = decision.action === 'REJECTED' ? 'BLOCKED' : outstanding ? 'HOLD' : 'ACTIVE';
    const overrideUntil = next === 'ACTIVE' && decision.action === 'APPROVED_OVERRIDE' ? until : null;
    await tx.accountCreditProfile.updateMany({
      where: { tenantId, accountId: hold.accountId, holdStatus: { not: 'BLOCKED' } },
      data: { holdStatus: next, overrideUntil },
    });
    await auditCredit(tx, tenantId, actorId, id, 'credit_hold.resolved', {
      accountId: hold.accountId, status: updated.status, reason: decision.reason,
      approvalRequestId: updated.approvalRequestId, overrideUntil: overrideUntil?.toISOString() ?? null,
    });
    return updated;
  });
}

export async function handleCreditDecision(
  prisma: FinancePrisma, tenantId: string, payload: Record<string, unknown>, approved: boolean,
) {
  const id = String(payload.recordId ?? '');
  const approvalRequestId = String(payload.requestId ?? payload.approvalRequestId ?? '');
  if (!id || !approvalRequestId) throw new NexusError('CREDIT_APPROVAL_MISSING', 'Missing hold or request ID.', 422);
  const actorId = String((approved ? payload.approvedById : payload.rejectedById) ?? payload.actorId ?? '');
  if (!actorId) throw new NexusError('CREDIT_APPROVER_MISSING', 'Missing finance decision maker.', 422);
  await resolveCreditHold(prisma, tenantId, id, actorId, {
    action: approved ? 'APPROVED_OVERRIDE' : 'REJECTED',
    reason: String(payload.comment ?? ('Finance policy decision ' + approvalRequestId)),
    approvalRequestId,
    // Explicit finance approval permits retry for one day, never a permanent bypass.
    overrideUntil: approved ? new Date(Date.now() + 86400000).toISOString() : undefined,
  });
}
