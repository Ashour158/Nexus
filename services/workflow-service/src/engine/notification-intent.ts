import { createHash } from 'node:crypto';
import { TOPICS } from '@nexus/kafka';
import { BusinessRuleError } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';
import type { ExecutionActor } from './authorization.js';
import { authorizeAction } from './authorization.js';
import type { ExecutionContext, NotificationProducer, WorkflowNode, WorkflowEdge } from './types.js';
import { handleEmailNode } from './nodes/email.node.js';
import { handleNotifyNode } from './nodes/notify.node.js';

export const OUTBOX_MUTATION_PUBLISHES = [{ topic: TOPICS.NOTIFICATIONS, eventType: 'notification.requested' }] as const;

export function intentWriter(db: Pick<WorkflowPrisma, 'outboxMessage'>, tenantId: string, stepId: string): NotificationProducer {

  return {
    async publish(topic, event) {
      if (event.tenantId !== tenantId || event.type !== 'notification.requested' || topic !== TOPICS.NOTIFICATIONS) {
        throw new BusinessRuleError('Unsupported workflow intent');
      }
      const payload = event.payload as { channel?: string; recipientId?: string };
      const key = [tenantId, stepId, 'notification.requested'];
      if (payload.channel === 'in_app' && payload.recipientId) key.push(payload.recipientId);
      const id = createHash('sha256').update(JSON.stringify(key)).digest('hex');
      await db.outboxMessage.createMany({ skipDuplicates: true, data: [{
        id, tenantId, key: tenantId, aggregateId: stepId, ...OUTBOX_MUTATION_PUBLISHES[0],
        headers: { tenantId, source: 'workflow-service', eventType: event.type,
          causationDepth: Number(event.causationDepth ?? 0), rootEventId: String(event.rootEventId ?? id) },
        payload: JSON.parse(JSON.stringify(event.payload)),
      }] });
    },
  };
}

// Only a failed terminal message with a recorded version can be retried.
// No earlier node is traversed, and the original intent key is reused even
// when the first insert succeeded but its acknowledgment was lost.
export async function retryNotification(db: WorkflowPrisma, tenantId: string, executionId: string,
  stepId: string, actor: ExecutionActor) {
  return db.$transaction(async tx => {
    const step = await tx.workflowStep.findFirst({
      where: { id: stepId, executionId, execution: { tenantId } },
      include: { execution: { include: { workflow: true } } },
    });
    if (!step || !['EMAIL', 'NOTIFY'].includes(step.nodeType) || actor.kind !== 'user'
      || !authorizeAction({ actor, actionType: step.nodeType }).allowed) throw new BusinessRuleError('Retry unavailable');
    const { workflow } = step.execution;
    const receipt = step.output as { intentVersion?: number; recovered?: boolean } | null;
    if (step.status === 'COMPLETED' && receipt?.recovered) return { recovered: true };
    const graph = workflow.nodes as unknown as WorkflowNode[];
    const edges = workflow.edges as unknown as WorkflowEdge[];
    const node = graph.find(n => n.id === step.nodeId && n.type === step.nodeType);
    const terminal = edges.filter(e => e.from === step.nodeId).every(e => graph.some(n => n.id === e.to && n.type === 'END'));
    if (!node || !terminal || !workflow.isActive || workflow.tenantId !== tenantId || step.execution.parentExecId
      || receipt?.intentVersion !== workflow.version || step.status !== 'FAILED' || step.execution.status !== 'FAILED') {
      throw new BusinessRuleError('Only a failed final notification on the same active version can be retried.');
    }
    const claim = await tx.workflowExecution.updateMany({
      where: { id: executionId, tenantId, status: 'FAILED', currentNodeId: step.nodeId,
        workflow: { version: workflow.version, isActive: true, tenantId } },
      data: { status: 'COMPLETED', completedAt: new Date(), currentNodeId: null, error: null },
    });
    if (!claim.count) return { recovered: false };
    const chain = (step.execution.triggerPayload as { _workflowChain?: { depth: number; rootEventId?: string } })._workflowChain;
    const context: ExecutionContext = {
      tenantId, executionId, workflowId: workflow.id, triggerPayload: step.input as Record<string, unknown>,
      producer: intentWriter(tx, tenantId, step.id), actor, causationDepth: chain?.depth, rootEventId: chain?.rootEventId,
    };
    const result = await (node.type === 'EMAIL' ? handleEmailNode : handleNotifyNode)(node, context);
    if (result.output?.skipped) throw new BusinessRuleError('Notification recipient missing.');
    await tx.workflowStep.update({
      where: { id: step.id, status: 'FAILED' },
      data: { status: 'COMPLETED', completedAt: new Date(), error: null, output: {
        intentVersion: workflow.version, recovered: true, originalError: step.error, retriedBy: actor.userId ?? null,
      } },
    });
    await tx.outboxMessage.create({ data: {
      topic: TOPICS.WORKFLOWS, eventType: 'workflow.completed', tenantId, aggregateId: executionId,
      headers: { tenantId, source: 'workflow-service', eventType: 'workflow.completed' },
      payload: { executionId, workflowId: workflow.id },
    } });
    return { recovered: true };
  });
}
