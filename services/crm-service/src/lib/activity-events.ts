import { AsyncLocalStorage } from 'node:async_hooks';
import { TOPICS, getCausation } from '@nexus/kafka';
import type { CrmPrisma } from '../prisma.js';
import type { Activity } from '../../../../node_modules/.prisma/crm-client/index.js';

// Suppress the generic, non-transactional activity.created hook only when
// this service explicitly writes the canonical event in the same transaction.
export const activityEventScope = new AsyncLocalStorage<boolean>();

export async function notifyTaskOwner(tx: Pick<CrmPrisma, 'outboxMessage'>, task: Activity) {
  if (task.type !== 'TASK' || task.entityType === 'COACHING') return;
  const { tenantId, id, ownerId } = task;
  await tx.outboxMessage.create({ data: {
    tenantId, topic: TOPICS.NOTIFICATIONS, eventType: 'notification.requested', aggregateId: id, key: id,
    headers: { tenantId, source: 'crm-service', eventType: 'notification.requested' },
    payload: { channel: 'in_app', recipientId: ownerId, notificationType: 'task.assigned',
      title: 'Task assigned to you', body: 'Open the task to review the due date and related record.',
      entityType: 'activity', entityId: id, actionUrl: '/tasks?taskId=' + id },
  } });
}

export async function recordActivityEvent(
  tx: Pick<CrmPrisma, 'outboxMessage'>,
  row: Activity,
  eventType: 'activity.created' | 'activity.completed',
) {
  // A private review must never be indexed, broadcast or forwarded to automations.
  if (row.entityType === 'COACHING') return;
  const { tenantId, id, ownerId, type, status, contactId, leadId, dealId, entityId, entityType, outcome } = row;
  const occurredAt = eventType === 'activity.created' ? row.createdAt : row.completedAt;
  const cause = getCausation();
  const data = {
    tenantId, aggregateId: id, key: id,
    headers: { source: 'crm-service', tenantId, eventType,
      ...(cause ? { causationDepth: cause.depth, rootEventId: cause.rootEventId ?? id } : {}) },
    payload: {
      id, activityId: id, type, status, ownerId, entityType, entityId,
      ...(row.accountId && { accountId: row.accountId }),
      ...(contactId && { contactId }), ...(leadId && { leadId }), ...(dealId && { dealId }), ...(outcome && { outcome }),
      dueDate: row.dueDate?.toISOString() ?? null, startDate: row.startDate?.toISOString() ?? null,
      endDate: row.endDate?.toISOString() ?? null, duration: row.duration ?? null,
      attendeeCount: row.attendees?.length ?? 0,
      occurredAt: (occurredAt ?? new Date()).toISOString(),
    },
  };
  if (eventType === 'activity.created') {
    await tx.outboxMessage.create({ data: { eventType: 'activity.created', topic: TOPICS.ACTIVITIES, ...data } });
  } else {
    await tx.outboxMessage.create({ data: { eventType: 'activity.completed', topic: TOPICS.ACTIVITIES, ...data } });
  }
}
