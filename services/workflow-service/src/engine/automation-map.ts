import { evaluateRuleSet } from './journey-steps.js';
import { resolveEntity, journeyEvents } from '../consumers/journey-enrollment.consumer.js';
import type { WorkflowPrisma } from '../prisma.js';
import { evaluateConditions } from '../services/automation-rules.service.js';
import { matchesFieldUpdate } from '../services/scheduled-actions.service.js';
import { evaluateConditions as matchesGraph } from '../consumers/trigger.consumer.js';
import { authorizeAction, type ExecutionActor } from './authorization.js';
import { buildRuleExecutionContext, simulateAutomationAction, type AutomationAction } from './automation-actions.js';

type Entry = { name: string; group: string; matched: boolean; writes: string[]; warnings: string[] };

function writesOf(actions: AutomationAction[], module: string) {
  return actions.flatMap(({ type: raw, config }) => {
    const type = String(raw).toUpperCase().replace(/^SETFIELD$/, 'SET_FIELD');
    const object = String(config?.entity ?? module).toLowerCase().replace(/s$/, '');
    if (type === 'ASSIGN') return [object + '.ownerId'];
    return ['SET_FIELD', 'UPDATE_FIELD'].includes(type) && config?.field ? [object + '.' + String(config.field)] : [];
  });
}

// Rules and workflows run on independent consumers. Preserve order within each
// group and flag potential writes on any branch, without promising cross-group order.
export async function previewImpact(db: WorkflowPrisma, tenantId: string, actor: ExecutionActor,
  draft: { id?: string; name: string; trigger: string; triggerConditions: unknown; nodes: unknown[] },
  payload: Record<string, unknown>, authorization?: string) {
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
  const coverage: string[] = [];
  const entity = resolveEntity(draft.trigger, payload);
  if (journeyEvents.includes(draft.trigger)) {
    if (!entity) coverage.push('Journey enrollment needs a sample record ID.');
    else {
      const journeys = await db.commandJourney.findMany({
        where: { tenantId, entityType: entity.entityType, status: 'ACTIVE' }, orderBy,
      });
      for (const j of journeys) {
        const trigger = (j.entryTrigger ?? {}) as { event?: string; match?: 'any' | 'all' };
        const matched = (!trigger.event || trigger.event === draft.trigger) && evaluateRuleSet(trigger, payload);
        entries.push({ group: 'Journey', name: j.name, matched,
          writes: writesOf(Array.isArray(j.steps) ? j.steps as unknown as AutomationAction[] : [], module),
          warnings: ['Existing enrollment and deferred branches are checked at runtime.'] });
      }
      coverage.push('Checked ' + journeys.length + ' active record journeys.');
    }
  } else coverage.push('Record journeys do not subscribe to this event.');
  coverage.push('Contact marketing journeys use separate entry triggers.');

  // Use caller credentials for read-only previews. Never fall back to internal tokens.
  async function read<T>(base: string | undefined, path: string, body?: object): Promise<T[]> {
    if (!base || !authorization?.startsWith('Bearer ')) throw new Error('No authenticated service');
    const response = await fetch(base.replace(/\/$/, '') + '/api/v1/' + path, {
      headers: { authorization, 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(3000),
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error('Service unavailable');
    const result = await response.json();
    if (!Array.isArray(result.data)) throw new Error('Incomplete response');
    return result.data;
  }
  try {
    const rows = await read<{ name: string; matched: boolean }>(process.env.APPROVAL_SERVICE_URL,
      'approval/policies/preview', { module, payload });
    let winner = false;
    for (const row of rows) {
      const warnings = row.matched && winner ? ['Earlier matching policy takes precedence.'] : [];
      entries.push({ group: 'Approval', name: row.name, matched: row.matched, writes: [], warnings });
      if (row.matched) winner = true;
    }
    coverage.push('Checked ' + rows.length + ' approval policies. Only the first match applies when approval is requested.');
  } catch { coverage.push('Approval policies unavailable. Check service configuration or settings access.'); }

  if (module !== 'deal') coverage.push('Blueprint stages apply to deals only.');
  else {
    type Playbook = { tenantId: string; name: string; isActive: boolean; pipelineId?: string;
      stages: { stageId: string; stageName: string; entryActions: AutomationAction[]; requiredFields: string[] }[] };
    const target = payload.toStageId ?? payload.stageId;
    if (!target) coverage.push('Blueprint stage preview needs stageId or toStageId.');
    else try {
      const started = Date.now();
      let count = 0;
      for (let page = 1; ; page++) {
        if (Date.now() - started > 4000 || page > 100) throw new Error('Incomplete playbook list');
        const books = await read<Playbook>(process.env.BLUEPRINT_SERVICE_URL, 'blueprints/playbooks?page=' + page);
        for (const book of books) {
          if (!book.isActive || book.tenantId !== tenantId) continue;
          count++;
          if (book.pipelineId && book.pipelineId !== payload.pipelineId) continue;
          for (const stage of book.stages.filter(s => s.stageId === target)) {
            const missing = stage.requiredFields.filter(field => payload[field] == null || payload[field] === '');
            entries.push({ group: 'Blueprint', name: book.name + ' / ' + stage.stageName, matched: true,
              writes: writesOf(stage.entryActions, module), warnings: missing.length ? ['Missing required fields: ' + missing.join(', ')] : [] });
          }
        }
        if (books.length < 50) break;
      }
      coverage.push('Checked ' + count + ' playbooks. Transition permission and exit rules still require validation.');
      if (!payload.pipelineId) coverage.push('Pipeline-specific playbooks need a pipelineId.');
    } catch { coverage.push('Blueprint coverage incomplete. Check service configuration or blueprint access.'); }
  }
  const changedFields = [...new Set([
    ...(Array.isArray(payload.changedFields) ? payload.changedFields.filter((f): f is string => typeof f === 'string') : []),
    ...Object.keys(payload.changes ?? {}),
  ])];
  const writes = entries.filter(entry => entry.matched).flatMap(entry => entry.writes);
  return { entries, coverage, changedFields, conflicts: [...new Set(writes.filter((field, i) => writes.indexOf(field) !== i))] };
}
