import { BusinessRuleError } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import { z } from 'zod';
import type { ChatbotPrisma } from '../prisma.js';

const actionType = 'OVERDUE_TASK_PRIORITY';
const agentId = 'followup-agent';
const task = z.object({
  id: z.string().cuid(), tenantId: z.string(), ownerId: z.string(), type: z.literal('TASK'),
  priority: z.enum(['LOW','NORMAL','HIGH']), status: z.enum(['PLANNED','IN_PROGRESS']),
  updatedAt: z.string().datetime(), dueDate: z.string().datetime(),
});
const receipt = task.extend({ actor: z.string(), recordedAt: z.string().datetime() });
type Task = z.infer<typeof task>;

export function priorityEnabled() {
  return process.env.AI_TASK_PRIORITY_ENABLED === 'true' && !!process.env.CRM_SERVICE_URL;
}

// Never use the service token for a reviewer action. CRM independently checks
// visibility, update permission, record sharing, locks and the quoted version.
async function activity(jwt: JwtPayload, authorization: string | undefined, id: string,
  change?: { version: string; priority: Task['priority'] }): Promise<Task> {
  if (!priorityEnabled() || !authorization?.startsWith('Bearer ')) throw new BusinessRuleError('Task priority changes are unavailable.');
  const root = process.env.CRM_SERVICE_URL!.replace(/(\/api\/v1)?\/?$/, '');
  const response = await fetch(root + '/api/v1/activities/' + z.string().cuid().parse(id), {
    method: change ? 'PATCH' : 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization, ...(change && { 'Content-Type': 'application/json', 'If-Match': JSON.stringify(change.version) }) },
    ...(change && { body: JSON.stringify({ priority: change.priority }) }),
  });
  if (!response.ok) throw new BusinessRuleError('CRM declined the task request. Check permissions and the current task version.');
  const { data } = z.object({ success: z.literal(true), data: task }).parse(await response.json());
  if (data.tenantId !== jwt.tenantId || data.id !== id || Date.parse(data.dueDate) >= Date.now()) {
    throw new BusinessRuleError('Only an open overdue task in this workspace is eligible.');
  }
  return data;
}

export async function proposePriority(db: ChatbotPrisma, jwt: JwtPayload, auth: string | undefined, id: string) {
  const before = await activity(jwt, auth, id);
  if (before.ownerId !== jwt.sub || before.priority === 'HIGH') {
    throw new BusinessRuleError('Choose your own overdue low or normal priority task.');
  }
  return db.agentActionLog.create({ data: {
    tenantId: jwt.tenantId, agentId, actionType, targetEntity: 'Activity', targetId: id,
    status: 'PROPOSED', requestedBy: jwt.sub, beforeSnapshot: before, proposedPayload: { priority: 'HIGH' },
    summary: 'Raise overdue task ' + before.id + ' from ' + before.priority + ' to HIGH',
    reasoning: 'The task is past due. Only the priority will change.', modelUsed: 'deterministic',
  } });
}

export async function applyPriority(db: ChatbotPrisma, jwt: JwtPayload, auth: string | undefined, id: string, undo: boolean) {
  const tenantId = jwt.tenantId;
  const status = undo ? 'EXECUTED' : 'APPROVED';
  const row = await db.agentActionLog.findFirst({ where: { tenantId, id, agentId, actionType, status,
    approvedBy: jwt.sub, approvedAt: { not: null }, requestedBy: { not: jwt.sub }, targetEntity: 'Activity' } });
  if (!row?.targetId || row.actionType !== actionType || row.approvedBy !== jwt.sub || !row.approvedAt) {
    throw new BusinessRuleError('No eligible reviewed priority change or verified version receipt.');
  }
  const policy = await db.agentAutonomyPolicy.findFirst({ where: { tenantId, agentId } });
  if (!undo && policy && (policy.autonomyLevel !== 'PROPOSE_APPROVE' || (policy.reviewerId && policy.reviewerId !== jwt.sub)
      || policy.updatedAt > row.approvedAt)) {
    throw new BusinessRuleError('Review policy changed or does not allow manual execution.');
  }
  const before = task.parse(row.beforeSnapshot);
  const expected = undo ? receipt.parse(row.afterSnapshot) : before;
  const current = await activity(jwt, auth, row.targetId);
  if (before.priority === 'HIGH' || before.id !== row.targetId || before.tenantId !== tenantId
    || before.ownerId !== row.requestedBy || current.ownerId !== before.ownerId
    || expected.id !== current.id || expected.tenantId !== tenantId || current.updatedAt !== expected.updatedAt
    || current.priority !== expected.priority || (undo && expected.priority !== 'HIGH')) {
    throw new BusinessRuleError('Task changed. This action cannot overwrite a newer edit.');
  }

  // Persist a non-replayable claim before making the remote write. A timeout
  // or lost receipt requires manual reconciliation. Never infer success from
  // the current field value, even when it matches our requested change.
  const attempt = { operation: undo ? 'undo' : 'execute', actor: jwt.sub, startedAt: new Date().toISOString() };
  const claim = await db.agentActionLog.updateMany({
    where: { tenantId, id, status, updatedAt: row.updatedAt, approvedBy: jwt.sub },
    data: { status: 'FAILED', proposedPayload: { priority: 'HIGH', attempt, reconciliationRequired: true } },
  });
  if (!claim.count) throw new BusinessRuleError('This action has already been claimed.');
  const priority = undo ? before.priority : 'HIGH';
  try {
    const result = await activity(jwt, auth, current.id, { version: current.updatedAt, priority });
    if (result.priority !== priority || result.ownerId !== before.ownerId || result.updatedAt === current.updatedAt) {
      throw new Error('Missing changed version');
    }
    const verified = { ...result, actor: jwt.sub, recordedAt: new Date().toISOString() };
    return await db.agentActionLog.update({
      where: { tenantId, id, status: 'FAILED' },
      data: undo ? {
        status: 'UNDONE', undoneAt: new Date(), undoneBy: jwt.sub,
        proposedPayload: { priority: 'HIGH', attempt, undoReceipt: verified },
      } : {
        status: 'EXECUTED', afterSnapshot: verified, proposedPayload: { priority: 'HIGH', attempt },
      },
    });
  } catch {
    throw new BusinessRuleError('Unconfirmed task change. Reconcile the task history before any further action.');
  }
}
