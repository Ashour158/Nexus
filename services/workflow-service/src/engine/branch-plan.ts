import { ValidationError } from '@nexus/service-utils';
import type { WorkflowEdge, WorkflowNode } from './types.js';

// Independent, unconditional paths execute in authored order. Compile the
// continuation once so a persisted step cursor also resumes the next path.
// Explicit FORK/JOIN and condition nodes keep their own dispatch semantics.
export function planBranches(nodes: WorkflowNode[], edges: WorkflowEdge[]) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const outgoing = new Map<string, WorkflowEdge[]>();
  const incoming = new Map<string, number>();
  const continuation = new Map<string, string>();
  for (const edge of edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }
  for (const [from, paths] of outgoing) {
    if (paths.length < 2 || !paths.some(edge => !edge.condition)) continue;
    const type = byId.get(from)?.type;
    if (type === 'FORK' || type === 'APPROVAL_REQUEST' || type === 'CONDITION' ||
        type === 'SLA_CHECK' || type === 'VALIDATION_RULE') continue;
    const invalid = () => new ValidationError('Ambiguous branches at ' + from + '. Use separate paths or an explicit Fork and Join.');
    if (paths.some(edge => edge.condition)) throw invalid();
    const seen = new Set([from]);
    for (const [index, path] of paths.entries()) {
      let cursor = path.to;
      for (;;) {
        const node = byId.get(cursor);
        if (!node || seen.has(cursor) || incoming.get(cursor) !== 1 ||
          ['FORK', 'JOIN', 'APPROVAL_REQUEST', 'CONDITION', 'WAIT', 'SLA_CHECK', 'VALIDATION_RULE'].includes(node.type)) throw invalid();
        seen.add(cursor);
        const next = outgoing.get(cursor) ?? [];
        if (!next.length) break;
        if (node.type === 'END' || next.length !== 1 || next[0].condition) throw invalid();
        cursor = next[0].to;
      }
      if (paths[index+1]) continuation.set(cursor, paths[index+1].to);
    }
  }
  return continuation;
}
