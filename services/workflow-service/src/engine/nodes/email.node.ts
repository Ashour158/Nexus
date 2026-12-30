import { renderText } from './automation-target.js';
import { TOPICS } from '@nexus/kafka';
import type { ExecutionContext, NodeResult, WorkflowNode } from '../types.js';

/**
 * EMAIL → publish a `notification.requested` event (channel `email`) on the
 * platform notifications topic. notification-service's notification-request
 * consumer sends the email via the SMTP channel (resolving the recipient address
 * from `to`, or from `recipientId` via the auth-service when `to` is omitted) and
 * also persists an in-app copy. Replaces the previous POST to a nonexistent
 * notification-service HTTP route.
 */
export async function handleEmailNode(
  node: WorkflowNode,
  context: ExecutionContext
): Promise<NodeResult> {
  const cfg = (node.config ?? {}) as {
    to?: string;
    toField?: string;
    recipientIdField?: string;
    subject?: string;
    body?: string;
    actionUrl?: string;
  };
  if (!context.simulate && !context.producer) return { output: { skipped: true, reason: 'no_producer' } };

  const to = cfg.to?.trim() ? renderText(cfg.to, context.triggerPayload) :
    cfg.toField ? String(context.triggerPayload[cfg.toField] ?? '').trim() : undefined;
  // An unresolved customer reference must not fall back to emailing the owner.
  if ((cfg.to?.trim() || cfg.toField) && (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))) {
    return { output: { skipped: true, reason: 'missing_recipient' } };
  }
  const subject = renderText(cfg.subject ?? 'Workflow email', context.triggerPayload).replace(/[\r\n]/g,' ');
  const recipientId = cfg.recipientIdField
    ? String(context.triggerPayload[cfg.recipientIdField] ?? '') || undefined
    : String(context.triggerPayload.ownerId ?? '') || undefined;
  if (!to && !recipientId) return { output: { skipped: true, reason: 'missing_recipient' } };

  // AU-5: forward the incremented cause-chain depth (loop guard).
  const nextDepth = (context.causationDepth ?? 0) + 1;
  const event = {
    type: 'notification.requested',
    tenantId: context.tenantId,
    causationDepth: nextDepth,
    ...(context.rootEventId ? { rootEventId: context.rootEventId } : {}),
    payload: {
      channel: 'email',
      to,
      recipientId,
      notificationType: 'workflow.email',
      title: subject,
      subject,
      body: renderText(cfg.body ?? '', context.triggerPayload),
      actionUrl: cfg.actionUrl,
      metadata: { executionId: context.executionId, workflowId: context.workflowId },
    },
  };

  // Dry-run (AU-3): describe the event that would be published; do not publish.
  if (context.simulate) {
    return { output: { simulated: true, wouldPublish: { topic: TOPICS.NOTIFICATIONS, event } } };
  }

  await context.producer!.publish(TOPICS.NOTIFICATIONS, event);

  return { output: { delivered: 'notification.requested', channel: 'email', to: to ?? null, recipientId: recipientId ?? null } };
}
