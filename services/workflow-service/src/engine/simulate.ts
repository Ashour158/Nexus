import { NotFoundError, ValidationError } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';
import type { WorkflowEdge, WorkflowNode } from './types.js';
import { handleConditionNode } from './nodes/condition.node.js';

// Keep simulation structurally isolated from live handlers, writes and queues.
// Conditions are evaluated against sample input. Other nodes describe intent.
export async function simulateWorkflow(
  prisma: Pick<WorkflowPrisma, 'workflowTemplate'>, tenantId: string, workflowId: string,
  triggerPayload: Record<string, unknown>
) {
  const workflow = await prisma.workflowTemplate.findFirst({
    where: { id: workflowId, tenantId }, select: { nodes: true, edges: true },
  });
  if (!workflow) throw new NotFoundError('Workflow', workflowId);
  const nodes = (Array.isArray(workflow.nodes) ? workflow.nodes : []) as unknown as WorkflowNode[];
  const edges = (Array.isArray(workflow.edges) ? workflow.edges : []) as unknown as WorkflowEdge[];
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (!nodes.length || nodes.length !== byId.size) throw new ValidationError('Invalid workflow graph');
  const steps: { nodeId: string; type: string; detail: string }[] = [];
  let current: string | null = nodes[0]!.id;
  const visited = new Set<string>();
  while (current) {
    if (visited.has(current)) throw new ValidationError('Cycle detected at ' + current);
    visited.add(current);
    const node: WorkflowNode | undefined = byId.get(current);
    if (!node) throw new ValidationError('Missing workflow node ' + current);
    const outgoing = edges.filter(e => e.from === node.id);
    let next: string | null = (outgoing.find(e => !e.condition) ?? outgoing[0])?.to ?? null;
    let detail = 'Would run ' + node.type.toLowerCase().replaceAll('_', ' ');
    if (node.type === 'CONDITION') {
      const result = await handleConditionNode(node, {
        tenantId, workflowId, triggerPayload, executionId: 'preview', simulate: true,
      }, edges);
      detail = result.output?.matched ? 'Matched sample input' : 'Did not match sample input';
      next = result.nextNodeId ?? null;
    } else if (node.type === 'END') {
      detail = 'End of workflow';
      next = null;
    } else if (['FORK', 'JOIN', 'APPROVAL_REQUEST', 'VALIDATION_RULE', 'SLA_CHECK'].includes(node.type)) {
      detail = 'Preview stops here. This step depends on runtime state.';
      next = null;
    }
    steps.push({ nodeId: current, type: node.type, detail });
    current = next;
  }
  return { simulated: true, workflowId, steps };
}
