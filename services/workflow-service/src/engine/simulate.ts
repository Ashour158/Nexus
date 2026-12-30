import { planBranches } from './branch-plan.js';
import { ValidationError } from '@nexus/service-utils';
import { evaluateConditions } from '../consumers/trigger.consumer.js';
import { authorizeAction, type ExecutionActor } from './authorization.js';
import { handleConditionNode } from './nodes/condition.node.js';
import { handleActionNode } from './nodes/action.node.js';
import { handleEmailNode } from './nodes/email.node.js';
import { handleNotifyNode } from './nodes/notify.node.js';
import type { WorkflowNode, WorkflowEdge } from './types.js';

const handlers = { ACTION: handleActionNode, WEBHOOK: handleActionNode, EMAIL: handleEmailNode, NOTIFY: handleNotifyNode };

// No Prisma, producer, queue or provider is supplied. Only audited dry-run
// handlers may be added. Stop before steps that need external context.
export async function previewGraph(
  tenantId: string, actor: ExecutionActor,
  graph: { nodes: unknown; edges: unknown; triggerConditions?: unknown },
  payload: Record<string, unknown>,
) {
  const nodes = graph.nodes as WorkflowNode[];
  const edges = graph.edges as WorkflowEdge[];
  const steps: Array<{ nodeId: string; type: string; detail: string }> = [];
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 500 || !Array.isArray(edges) || edges.length > 2000 ||
      nodes.some(node => !node?.id || typeof node.type !== 'string')) throw new ValidationError('Invalid graph');
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (nodes.length !== byId.size || edges.some(edge => !edge || !byId.has(edge.from) || !byId.has(edge.to))) {
    throw new ValidationError('Fix duplicate or missing nodes before previewing.');
  }
  if (!evaluateConditions(graph.triggerConditions, payload)) return { steps, reason: 'Trigger filters did not match.' };
  const context = { tenantId, actor, triggerPayload: payload, simulate: true, executionId: 'preview', workflowId: 'preview' };
  let id: string | undefined = nodes[0]!.id;
  const continuation = planBranches(nodes, edges);
  const seen = new Set<string>();
  while (id) {
    if (seen.has(id)) return { steps, reason: 'Stopped at a cycle on ' + id };
    if (steps.length >= 100) return { steps, reason: 'Truncated after 100 steps.' };
    seen.add(id);
    const node: WorkflowNode = byId.get(id)!;
    const outgoing = edges.filter(edge => edge.from === node.id);
    let next: string | undefined = (outgoing.find(edge => !edge.condition) ?? outgoing[0])?.to;
    let detail: string = node.type;
    if (node.type === 'CONDITION') {
      if (!node.config?.field || !node.config.operator || outgoing.length !== 2 ||
        !['true','false'].every(branch => outgoing.some(edge => edge.condition === branch))) {
        throw new ValidationError('Incomplete condition at ' + id);
      }
      const result = await handleConditionNode(node, context, edges);
      detail = result.output?.matched ? 'Condition matched' : 'Condition did not match';
      next = result.nextNodeId ?? undefined;
    } else if (node.type === 'END') next = undefined;
    else if (node.type !== 'TRIGGER') {
      if (!Object.hasOwn(handlers, node.type)) {
        return { steps, reason: 'Stopped before ' + id + ' (' + node.type + '). This step requires runtime validation.' };
      }
      const actionType = node.type === 'ACTION' ? 'WEBHOOK' : node.type;
      const auth = authorizeAction({ actor, actionType });
      if (!auth.allowed) return { steps, reason: id + ' requires ' + auth.permission };
      try {
        const result = await handlers[node.type as keyof typeof handlers](node, context);
        if (!result.output?.simulated) return { steps, reason: 'Invalid action at ' + id + ' (' + String(result.output?.reason ?? 'configuration') + ')' };
      } catch {
        return { steps, reason: 'Invalid action configuration at ' + id };
      }
      detail = node.type;
    }
    steps.push({ nodeId: id, type: node.type, detail });
    id = next ?? continuation.get(node.id);
  }
  return { steps, reason: 'End of preview. No actions executed.' };
}
