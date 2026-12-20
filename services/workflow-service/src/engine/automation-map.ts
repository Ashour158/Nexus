import type { WorkflowPrisma } from '../prisma.js';
import { evaluateConditions } from '../services/automation-rules.service.js';
import { matchesFieldUpdate } from '../services/scheduled-actions.service.js';
import { evaluateConditions as matchesGraph } from '../consumers/trigger.consumer.js';
import { authorizeAction, type ExecutionActor } from './authorization.js';
import { buildRuleExecutionContext, simulateAutomationAction, type AutomationAction } from './automation-actions.js';

type Entry = { name: string; group: string; matched: boolean; writes: string[]; warnings: string[] };

function writesOf(actions: AutomationAction[], module: string) {
  return actions.flatMap(({ type, config }) => {
    const object = String(config?.entity ?? module).toLowerCase().replace(/s$/, '');
    if (type === 'ASSIGN') return [object + '.ownerId'];
    return ['SET_FIELD', 'UPDATE_FIELD'].includes(type) && config?.field ? [object + '.' + String(config.field)] : [];
  });
}

// Rules and workflows run on independent consumers. Preserve order within each
// group and flag potential writes on any branch, without promising cross-group order.
export async function previewImpact(db: WorkflowPrisma, tenantId: string, actor: ExecutionActor,
  draft: { id?: string; name: string; trigger: string; triggerConditions: unknown; nodes: unknown[] },
  payload: Record<string, unknown>) {
  const module = draft.trigger.split('.')[0]!;
  const orderBy = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];
  const [rules, graphs] = await Promise.all([
    db.automationRule.findMany({ where: { tenantId, module, triggerEvent: draft.trigger, isActive: true }, orderBy }),
    db.workflowTemplate.findMany({ where: { tenantId, trigger: draft.trigger, isActive: true }, orderBy }),
  ]);
  const entries: Entry[] = [];
  for (const rule of rules) {
    const matched = evaluateConditions(rule.conditions, payload)
      && (rule.triggerType !== 'field_update' || matchesFieldUpdate(rule.triggerConfig, payload));
    const actions = Array.isArray(rule.actions) ? rule.actions as unknown as AutomationAction[] : [];
    const delayed = Array.isArray(rule.scheduledActions) ? rule.scheduledActions as unknown as { action: AutomationAction }[] : [];
    const warnings: string[] = [];
    if (rule.triggerType === 'date_time' || delayed.length) warnings.push('Deferred actions depend on the record at delivery time.');
    if (matched) {
      const context = buildRuleExecutionContext(tenantId, rule.id, 'preview', payload, undefined, { actor, simulate: true });
      for (const [index, action] of actions.entries()) {
        if (!authorizeAction({ actor, actionType: action.type, module }).allowed) {
          warnings.push(action.type + ' requires additional permissions.');
          continue;
        }
        try {
          const result = await simulateAutomationAction(action, context, index);
          if (!result.output?.simulated) warnings.push(action.type + ' unavailable for this sample.');
        } catch { warnings.push(action.type + ' needs runtime validation.'); }
      }
    }
    entries.push({ name: rule.name, group: 'Rule', matched, warnings,
      writes: writesOf([...actions, ...delayed.map(item => item.action).filter(Boolean)], module) });
  }
  for (const graph of [...graphs.filter(g => g.id !== draft.id), draft]) {
    const actions = Array.isArray(graph.nodes) ? graph.nodes as unknown as AutomationAction[] : [];
    entries.push({ name: graph.name, group: graph === draft ? 'Draft' : 'Workflow',
      matched: matchesGraph(graph.triggerConditions, payload), writes: writesOf(actions, module), warnings: [] });
  }
  const writes = entries.filter(entry => entry.matched).flatMap(entry => entry.writes);
  return { entries, conflicts: [...new Set(writes.filter((field, i) => writes.indexOf(field) !== i))] };
}
