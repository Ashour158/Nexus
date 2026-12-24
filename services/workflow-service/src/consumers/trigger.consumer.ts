import { evaluateConditions as matchesEscalation } from '../services/automation-rules.service.js';
import { createEscalationService } from '../services/escalation.js';
import { NexusConsumer, TOPICS } from '@nexus/kafka';
import type { WorkflowPrisma } from '../prisma.js';
import { createExecutionsService } from '../services/executions.service.js';
import type { NexusProducer } from '@nexus/kafka';
import { readCausationDepth, readRootEventId, TICKET_TOPIC } from './automation.consumer.js';
import { onWithTenant } from './tenant.js';

interface TriggerCondition {
  field?: string;
  operator?: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'in';
  value?: unknown;
}

function evaluateCondition(
  condition: TriggerCondition,
  payload: Record<string, unknown>
): boolean {
  if (!condition.field || !condition.operator) return true;
  const actual = payload[condition.field];
  const expected = condition.value;

  switch (condition.operator) {
    case 'eq':
      return actual === expected;
    case 'neq':
      return actual !== expected;
    case 'gt':
      return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
    case 'gte':
      return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
    case 'lt':
      return typeof actual === 'number' && typeof expected === 'number' && actual < expected;
    case 'lte':
      return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;
    case 'contains':
      return (
        typeof actual === 'string' &&
        typeof expected === 'string' &&
        actual.includes(expected)
      );
    case 'in':
      return (
        Array.isArray(expected) && expected.includes(actual as never)
      );
    default:
      return true;
  }
}

export function evaluateConditions(
  conditionsJson: unknown,
  payload: Record<string, unknown>
): boolean {
  if (!conditionsJson || typeof conditionsJson !== 'object') return true;
  const conditions = conditionsJson as { rules?: TriggerCondition[]; match?: 'all' | 'any' };
  const rules = Array.isArray(conditions.rules) ? conditions.rules : [];
  if (rules.length === 0) return true;

  const match = conditions.match ?? 'all';
  const results = rules.map((rule) => evaluateCondition(rule, payload));
  return match === 'any' ? results.some(Boolean) : results.every(Boolean);
}

export async function startTriggerConsumer(
  prisma: WorkflowPrisma,
  producer: NexusProducer,
  log?: { info?: (obj: unknown, msg?: string) => void; warn?: (obj: unknown, msg?: string) => void }
): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('workflow-service.triggers');
  const executions = createExecutionsService(prisma, producer);

  const bounded = (event: { eventId?: string; type: string; tenantId: string; payload: Record<string, unknown> }) => {
    const depth = readCausationDepth(event);
    const configured = Number(process.env.AUTOMATION_MAX_CAUSATION_DEPTH);
    if (depth >= (Number.isSafeInteger(configured) && configured > 0 ? configured : 5)) {
      log?.warn?.({ eventId: event.eventId, tenantId: event.tenantId, depth }, 'Stopped recursive workflow');
      return null;
    }
    const rootEventId = readRootEventId(event) ?? event.eventId;
    const module = event.type.split('.')[0] ?? '';
    const recordId = event.payload[module + 'Id'] ?? event.payload.id;
    const link = ['deal','contact','lead','account','ticket','quote','invoice'].includes(module) && typeof recordId === 'string'
      ? { [module + 'Id']: recordId, entityId: recordId, entityType: module } : {};
    return { ...event.payload, ...link, _workflowChain: { depth, rootEventId } };
  };

  const onEvent = async (event: {
    type: string;
    tenantId: string;
    eventId?: string;
    payload: Record<string, unknown>;
  }) => {
    const payload = bounded(event);
    if (!payload) return;
    await handleEscalationEvent(prisma,event);
    const active = await prisma.workflowTemplate.findMany({
      where: { tenantId: event.tenantId, trigger: event.type, isActive: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, triggerConditions: true },
    });
    for (const wf of active) {
      // Evaluate trigger conditions before firing
      if (!evaluateConditions(wf.triggerConditions, event.payload)) {
        continue;
      }
      // Idempotent per (workflow, event id): a redelivered, replayed or
      // crash-retried event must not start a second execution. The guard is the
      // unique index on WorkflowExecution — durable, unlike the in-process
      // idempotency cache, which is empty after a restart. See
      // createExecutionForEvent for why the claim lives in the execution row.
      const execution = await executions.createExecutionForEvent(
        event.tenantId,
        wf.id,
        event.type,
        payload,
        event.eventId
      );
      if (!execution) {
        log?.info?.(
          {
            eventId: event.eventId,
            eventType: event.type,
            tenantId: event.tenantId,
            workflowId: wf.id,
          },
          'Trigger consumer: event already started an execution for this workflow; skipping'
        );
        continue;
      }
      await executions.runExecution(execution.id);
    }
  };

  onWithTenant(consumer, 'deal.created', onEvent);
  onWithTenant(consumer, 'deal.stage_changed', onEvent);
  onWithTenant(consumer, 'deal.won', onEvent);
  onWithTenant(consumer, 'deal.lost', onEvent);
  onWithTenant(consumer, 'lead.created', onEvent);
  onWithTenant(consumer, 'lead.converted', onEvent);
  onWithTenant(consumer, 'lead.qualified', onEvent);
  onWithTenant(consumer, 'activity.overdue', onEvent);
  onWithTenant(consumer, 'ticket.resolved', onEvent);
  onWithTenant(consumer, 'activity.created', onEvent);
  onWithTenant(consumer, 'activity.completed', onEvent);
  onWithTenant(consumer, 'invoice.created', onEvent);
  onWithTenant(consumer, 'invoice.paid', onEvent);
  onWithTenant(consumer, 'invoice.overdue', onEvent);
  onWithTenant(consumer, 'invoice.cleared', onEvent);
  onWithTenant(consumer, 'invoice.voided', onEvent);
  onWithTenant(consumer, 'invoice.credited', onEvent);
  onWithTenant(consumer, 'invoice.credit.reversed', onEvent);
  onWithTenant(consumer, 'ticket.created', onEvent);
  onWithTenant(consumer, 'ticket.closed', onEvent);
  onWithTenant(consumer, 'quote.created', onEvent);
  onWithTenant(consumer, 'quote.sent', onEvent);
  onWithTenant(consumer, 'quote.accepted', onEvent);
  onWithTenant(consumer, 'quote.rejected', onEvent);
  onWithTenant(consumer, 'contact.created', onEvent);
  onWithTenant(consumer, 'contact.updated', onEvent);
  onWithTenant(consumer, 'contact.archived', onEvent);
  onWithTenant(consumer, 'contact.merged', onEvent);
  onWithTenant(consumer, 'contact.restored', onEvent);
  onWithTenant(consumer, 'account.created', onEvent);
  onWithTenant(consumer, 'account.updated', onEvent);
  onWithTenant(consumer, 'account.archived', onEvent);
  onWithTenant(consumer, 'account.merged', onEvent);
  onWithTenant(consumer, 'account.restored', onEvent);
  onWithTenant(consumer, 'approval.request.approved', onEvent);
  onWithTenant(consumer, 'approval.request.rejected', onEvent);

  // Custom-button RUN_WORKFLOW action: metadata-service emits
  // `custom_button.workflow.trigger` on the workflows topic when a CustomButton
  // with actionType RUN_WORKFLOW is executed. Unlike the event-keyed triggers
  // above (which match every active workflow whose `trigger` equals the event
  // type), this targets ONE specific workflow by the `workflowId` carried in the
  // payload, so it bypasses the trigger-match lookup and starts that workflow
  // directly — reusing the same createExecution → runExecution path.
  const onCustomButtonWorkflowTrigger = async (event: {
    type: string;
    tenantId: string;
    eventId?: string;
    payload: Record<string, unknown>;
  }) => {
    const payload = bounded(event);
    if (!payload) return;
    const workflowId = event.payload.workflowId;
    if (typeof workflowId !== 'string' || workflowId.length === 0) return;
    const wf = await prisma.workflowTemplate.findFirst({
      where: { id: workflowId, tenantId: event.tenantId, isActive: true },
      select: { id: true },
    });
    // Unknown / cross-tenant / inactive workflow id — ack and drop.
    if (!wf) return;
    // Same idempotency guard as the event-keyed path: one execution per
    // (workflow, event id). A button press delivered twice must not run twice.
    const execution = await executions.createExecutionForEvent(
      event.tenantId,
      wf.id,
      event.type,
      payload,
      event.eventId
    );
    if (!execution) return;
    await executions.runExecution(execution.id);
  };
  onWithTenant(consumer, 'custom_button.workflow.trigger', onCustomButtonWorkflowTrigger);

  await consumer.subscribe([
    TOPICS.DEALS,
    TOPICS.LEADS,
    TOPICS.ACTIVITIES,
    TOPICS.QUOTES,
    TOPICS.INVOICES,
    TOPICS.PAYMENTS,
    TICKET_TOPIC,
    TOPICS.CONTACTS,
    TOPICS.ACCOUNTS,
    TOPICS.NOTIFICATIONS,
    TOPICS.WORKFLOWS,
  ]);
  await consumer.start();
  return consumer;
}

/** New records start matching ladders. A terminal transition stops future tiers. */
export async function handleEscalationEvent(prisma:WorkflowPrisma,event:{tenantId:string;type:string;payload:Record<string,unknown>}) {
  const [module,verb]=event.type.split('.');
  if (!module || !['lead','contact','account','deal','ticket'].includes(module)) return;
  const {tenantId,payload}=event;
  const recordId=payload[module+'Id'] ?? payload.id;
  if(typeof recordId!=='string'||!recordId) return;
  if (verb!=='created') {
    if (['resolved','closed','converted','won','lost','archived','merged'].includes(verb??'')) {
      await prisma.escalationInstance.updateMany({where:{tenantId,module,recordId,status:'ACTIVE'},data:{status:'RESOLVED',resolvedAt:new Date()}});
    }
    return;
  }
  const service=createEscalationService(prisma);
  for(const rule of await service.list(tenantId,{module,isActive:true})){
    if(!matchesEscalation(rule.criteria,payload)) continue;
    if(await prisma.escalationInstance.findFirst({where:{tenantId,ruleId:rule.id,recordId},select:{id:true}})) continue;
    // No contact PII is needed for a timeout or an in-app notification.
    await service.startInstance(tenantId,rule.id,module,recordId,{
      id:recordId,[module+'Id']:recordId,ownerId:payload.ownerId??payload.assigneeId??rule.createdBy,
      status:payload.status,priority:payload.priority,
    });
  }
}
