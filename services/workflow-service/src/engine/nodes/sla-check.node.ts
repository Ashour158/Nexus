import type { ExecutionContext, NodeResult, WorkflowEdge, WorkflowNode } from '../types.js';

/**
 * SLA_CHECK node — evaluates whether an entity (deal, lead, etc.) is within SLA.
 * Queries the SLA engine to check if the entity has breached any SLA definitions.
 *
 * Config:
 *   - entityType: string — e.g. 'deal', 'lead'
 *   - entityId: string — the record ID to check
 *   - slaId: string? — optional specific SLA definition to check against
 *
 * Branching:
 *   After computing `withinSla`, the node routes down an outgoing edge whose
 *   `condition` label matches the result:
 *     - within SLA   → edge labelled 'within' | 'ok' | 'true' | 'pass'
 *     - breached SLA → edge labelled 'breached' | 'breach' | 'false' | 'fail'
 *   When the workflow does not model branches (no matching labelled edge),
 *   `nextNodeId` is left `undefined` so the executor follows the default
 *   unconditional edge — preserving the previous linear behaviour.
 *   Fail-closed: on any error the node throws rather than reporting within-SLA.
 */
function selectSlaEdge(
  nodeId: string,
  edges: WorkflowEdge[],
  withinSla: boolean
): string | undefined {
  const outgoing = edges.filter((e) => e.from === nodeId);
  if (outgoing.length === 0) return undefined;
  const wantLabels = withinSla
    ? ['within', 'ok', 'true', 'pass', 'yes']
    : ['breached', 'breach', 'false', 'fail', 'no'];
  const labelled = outgoing.find(
    (e) => typeof e.condition === 'string' && wantLabels.includes(e.condition.trim().toLowerCase())
  );
  // Only override the default flow when the workflow actually models this branch.
  return labelled?.to ?? undefined;
}

export async function handleSlaCheckNode(
  node: WorkflowNode,
  context: ExecutionContext,
  edges: WorkflowEdge[] = []
): Promise<NodeResult> {
  const cfg = (node.config ?? {}) as {
    entityType?: string;
    entityId?: string;
    slaId?: string;
  };

  // Fail closed. This node used to call this service's own /sla/check over HTTP
  // with the mesh token as a Bearer; the route requires a user JWT, so every
  // call was 401'd, the catch below assumed within-SLA, and the "within" edge was
  // taken every time. A breached SLA therefore never fired its branch and nothing
  // looked wrong. The evaluator is handed in by the executor now, and when it
  // cannot answer the node raises an error that names the node, the SLA and the
  // entity rather than reporting a pass it did not check.
  const sla = context.sla;
  if (!sla) {
    throw new Error(
      `SLA_CHECK node "${node.id}" has no SLA evaluator on its execution context; refusing to report within-SLA without checking (entity ${cfg.entityType ?? '?'}/${cfg.entityId ?? '?'})`
    );
  }

  try {
    const result = await sla.checkSla(
      context.tenantId,
      cfg.entityType ?? '',
      cfg.entityId ?? '',
      cfg.slaId
    );
    return {
      nextNodeId: selectSlaEdge(node.id, edges, result.withinSla),
      output: {
        withinSla: result.withinSla,
        breaches: result.breaches ?? [],
      },
    };
  } catch (err) {
    // No pass is reported when the check did not run: an SLA branch that reads
    // "within" because the evaluator failed is how breaches go unnoticed.
    throw new Error(
      `SLA_CHECK node "${node.id}" could not evaluate ${cfg.entityType ?? '?'}/${cfg.entityId ?? '?'}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
