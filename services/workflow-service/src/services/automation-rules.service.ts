import { BusinessRuleError, NotFoundError } from '@nexus/service-utils';
import { TOPICS } from '@nexus/kafka';
import type { WorkflowPrisma } from '../prisma.js';
import type { NotificationProducer } from '../engine/types.js';
import {
  SUPPORTED_ACTION_TYPES,
  buildRuleExecutionContext,
  executeAutomationAction,
  isSupportedActionType,
  simulateAutomationAction,
  type AutomationAction,
} from '../engine/automation-actions.js';
import { ActionHttpError } from '../engine/nodes/action.node.js';
import { assertSameTenant, authorizeAction, type ExecutionActor } from '../engine/authorization.js';
import { createRunLog, type RunLog } from './run-log.js';
import { validateScheduledRule } from './rule-schedule.js';
import {
  enqueueDelayedActions,
  scheduleDateTriggers,
  matchesFieldUpdate,
  DELAY_UNITS,
  DATE_DIRECTIONS,
} from './scheduled-actions.service.js';

// ─── Loop-guard + rate-cap tunables (AU-5) ──────────────────────────────────

/** Max cause-chain depth before a rule is refused (event-storm circuit breaker). */
const MAX_CAUSATION_DEPTH = Number(process.env.AUTOMATION_MAX_CAUSATION_DEPTH ?? 5);
/** Per-tenant rule-execution budget within the sliding window. */
const TENANT_RATE_MAX = Number(process.env.AUTOMATION_TENANT_RATE_MAX ?? 500);
const TENANT_RATE_WINDOW_MS = Number(process.env.AUTOMATION_TENANT_RATE_WINDOW_MS ?? 60_000);

/**
 * In-memory per-tenant sliding-window rate limiter for rule executions (AU-5).
 * Per-instance (not shared across replicas) — a coarse safety cap against runaway
 * fan-out, not a precise quota. Deliberately dependency-free so it cannot itself
 * become a failure point in the consumer loop.
 */
const tenantExecWindows = new Map<string, number[]>();
function tryAcquireTenantBudget(tenantId: string): boolean {
  const now = Date.now();
  const cutoff = now - TENANT_RATE_WINDOW_MS;
  const hits = (tenantExecWindows.get(tenantId) ?? []).filter((t) => t > cutoff);
  if (hits.length >= TENANT_RATE_MAX) {
    tenantExecWindows.set(tenantId, hits);
    return false;
  }
  hits.push(now);
  tenantExecWindows.set(tenantId, hits);
  return true;
}

/**
 * Thrown by `handleEvent` when one or more matched rules hit a *transient*
 * processing failure (5xx/429 after node-level retries, network/timeout, or an
 * unexpected error such as a DB fault). Propagated out of the consumer so the
 * NexusConsumer retry+DLQ machinery retains the event for replay (AU-4). A purely
 * *permanent* failure (4xx bad-request, unsupported action, bad config) is NOT
 * transient — it is recorded on the run row and dropped, never DLQ'd, because a
 * retry can never succeed.
 */
export class AutomationProcessingError extends Error {
  constructor(
    message: string,
    public readonly failedRuleIds: string[]
  ) {
    super(message);
    this.name = 'AutomationProcessingError';
  }
}

/** Classify an action error: transient (worth retry/DLQ) vs permanent. */
function isTransientError(err: unknown): boolean {
  if (err instanceof ActionHttpError) return err.status >= 500 || err.status === 429;
  if (err instanceof Error) {
    // Config/validation style messages are permanent; anything else (DB, network,
    // timeout, unexpected) is treated as transient so it gets a retry + DLQ.
    if (/unsupported|unknown automation action|missing|invalid|not writable|4\d\d/i.test(err.message)) {
      return false;
    }
    return true;
  }
  return true;
}

// ─── Condition evaluation ───────────────────────────────────────────────────

export type ConditionOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'in'
  | 'not_in'
  | 'exists'
  | 'not_exists'
  | 'is_empty'
  | 'is_not_empty';

export interface RuleCondition {
  field: string;
  operator: ConditionOperator;
  value?: unknown;
}

export const SUPPORTED_OPERATORS: ConditionOperator[] = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'in',
  'not_in',
  'exists',
  'not_exists',
  'is_empty',
  'is_not_empty',
];

/** Resolve a possibly dot-pathed field against the payload (e.g. "deal.amount"). */
function resolveField(payload: Record<string, unknown>, field: string): unknown {
  if (field in payload) return payload[field];
  return field.split('.').reduce<unknown>((acc, part) => {
    if (acc && typeof acc === 'object' && part in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, payload);
}

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
}

export function evaluateCondition(
  condition: RuleCondition,
  payload: Record<string, unknown>
): boolean {
  const actual = resolveField(payload, condition.field);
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
      if (Array.isArray(actual)) return actual.includes(expected as never);
      return typeof actual === 'string' && actual.includes(String(expected));
    case 'not_contains':
      if (Array.isArray(actual)) return !actual.includes(expected as never);
      return typeof actual === 'string' ? !actual.includes(String(expected)) : true;
    case 'starts_with':
      return typeof actual === 'string' && actual.startsWith(String(expected));
    case 'ends_with':
      return typeof actual === 'string' && actual.endsWith(String(expected));
    case 'in':
      return Array.isArray(expected) && expected.includes(actual as never);
    case 'not_in':
      return Array.isArray(expected) && !expected.includes(actual as never);
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'not_exists':
      return actual === undefined || actual === null;
    case 'is_empty':
      return isEmpty(actual);
    case 'is_not_empty':
      return !isEmpty(actual);
    default:
      return false;
  }
}

/** AND-combine an array of conditions. Empty/invalid ⇒ matches (fires always). */
export function evaluateConditions(
  conditions: unknown,
  payload: Record<string, unknown>
): boolean {
  if (!Array.isArray(conditions) || conditions.length === 0) return true;
  return (conditions as RuleCondition[]).every((c) => {
    if (!c || typeof c.field !== 'string' || typeof c.operator !== 'string') return true;
    return evaluateCondition(c, payload);
  });
}

// ─── Meta catalog (for admin UI pickers) ────────────────────────────────────

/**
 * Catalog of supported modules and their trigger events. Derived from the domain
 * events actually published across the platform. This is the contract the admin
 * UI renders pickers from.
 */
export const AUTOMATION_MODULES: Record<string, string[]> = {
  lead: ['lead.bulk.deleted', 'lead.bulk.updated', 'lead.routed',
    'lead.created',
    'lead.updated',
    'lead.assigned',
    'lead.converted',
    'lead.captured',
    'lead.archived',
    'lead.restored',
  ],
  contact: ['contact.bulk.deleted', 'contact.bulk.updated', 'contact.created', 'contact.updated', 'contact.archived', 'contact.merged', 'contact.restored'],
  account: ['account.bulk.deleted', 'account.bulk.updated', 'account.routed', 'account.created', 'account.updated', 'account.archived', 'account.merged', 'account.restored'],
  deal: ['deal.bulk.deleted', 'deal.bulk.updated', 'deal.meddic_updated',
    'deal.created',
    'deal.updated',
    'deal.stage_changed',
    'deal.won',
    'deal.lost',
    'deal.assigned',
    'deal.at_risk',
    'deal.rotten',
    'deal.reopened',
    'deal.archived',
    'deal.restored',
    'deal.team.updated',
  ],
  activity: ['activity.created', 'activity.completed', 'activity.overdue'],
  quote: ['quote.approval.advanced', 'quote.restored', 'quote.revised_from_drq', 'quote.superseded', 'quote.version.snapshotted',
    'quote.created',
    'quote.updated',
    'quote.sent',
    'quote.accepted',
    'quote.rejected',
    'quote.approved',
    'quote.expired',
    'quote.viewed',
    'quote.signed',
    'quote.voided',
  ],
  rfq: ['rfq.deleted', 'rfq.updated', 'rfq.created', 'rfq.submitted_for_review', 'rfq.ready_for_quote', 'rfq.converted_to_quote', 'rfq.cancelled'],
  invoice: ['invoice.created', 'invoice.sent', 'invoice.paid'],
  payment: ['payment.received'],
  contract: ['contract.deleted', 'contract.created', 'contract.signed', 'contract.terminated'],
  subscription: ['subscription.creation_failed',
    'subscription.created',
    'subscription.renewed',
    'subscription.cancelled',
    'subscription.past_due',
    'subscription.dunning',
  ],
  commission: ['commission.calculated', 'commission.approved', 'commission.clawback'],
  ticket: ['ticket.csat.requested', 'ticket.routed',
    'ticket.created',
    'ticket.updated',
    'ticket.assigned',
    'ticket.status_changed',
    'ticket.resolved',
    'ticket.closed',
    'ticket.reopened',
    'ticket.comment_added',
    'ticket.sla.breached',
  ],
  campaign: [
    'campaign.created',
    'campaign.updated',
    'campaign.launched',
    'campaign.status_changed',
    'campaign.member_added',
  ],
  approval: ['approval.step.advanced', 'approval.step.delegated',
    'approval.request.created',
    'approval.request.approved',
    'approval.request.rejected',
    'approval.request.escalated',
  ],
  sla: ['sla.breached'],
  blueprint: ['blueprint.playbook.created', 'blueprint.playbook.updated', 'blueprint.stage.upserted', 'blueprint.sweep.degraded', 'blueprint.transition.completed', 'blueprint.transition.created', 'blueprint.transition.function'],
  cadence: ['cadence.enrolled', 'cadence.step.failed', 'cadence.step.processed'],
  credit_note: ['credit_note.issued'],
  customfield: ['customfield.created', 'customfield.deleted', 'customfield.updated'],
  forecast: ['forecast.reviewed', 'forecast.submitted'],
  journey: ['journey.completed', 'journey.enrolled', 'journey.failed', 'journey.step'],
  kit: ['kit.created', 'kit.deleted', 'kit.updated'],
  note: ['note.created', 'note.deleted', 'note.updated'],
  order: ['order.cancelled', 'order.fulfillment.created', 'order.fulfillment.progressed', 'order.fulfillment.updated', 'order.units.accepted'],
  pipeline: ['pipeline.created', 'pipeline.deleted', 'pipeline.updated'],
  portal: ['portal.case.commented', 'portal.case.submitted', 'portal.deal.registered'],
  pricebook: ['pricebook.created', 'pricebook.deleted', 'pricebook.updated'],
  record: ['record.reassigned'],
  records: ['records.bulk.reassigned'],
  stage: ['stage.created', 'stage.deleted', 'stage.updated'],
};

export function buildMetaCatalog() {
  return {
    modules: Object.entries(AUTOMATION_MODULES).map(([module, triggerEvents]) => ({
      module,
      triggerEvents,
    })),
    actionTypes: SUPPORTED_ACTION_TYPES,
    operators: SUPPORTED_OPERATORS,
  };
}

// ─── Builder meta (Zoho-style visual rule builder) ──────────────────────────

/** Trigger classifications the rule builder can author. */
export const TRIGGER_TYPES = [
  {
    value: 'record_action',
    label: 'Record action',
    description: 'Fire when the trigger event occurs (create / update / stage change / …).',
  },
  {
    value: 'field_update',
    label: 'Field update',
    description: 'Fire only when a specific field changes to / from a value.',
    config: { fieldUpdate: { field: 'string', from: 'any?', to: 'any?' } },
  },
  {
    value: 'date_time',
    label: 'Date / time',
    description: 'Fire relative to a date field on the record, e.g. 3 days before Deal.expectedCloseDate.',
    config: { dateTriggers: [{ dateField: 'string', offset: 'number', unit: 'minutes|hours|days', direction: 'before|after' }] },
  },
  {
    value: 'scheduled',
    label: 'Scheduled / delayed',
    description: 'Fire follow-up actions a fixed delay after the trigger event.',
  },
  {
    value: 'schedule',
    label: 'On a schedule',
    description: 'Run on a recurring schedule (for example every weekday at 09:00), with no record needed.',
    config: { schedule: { cron: 'minute hour day-of-month month day-of-week', timezone: 'IANA zone' } },
  },
] as const;

/**
 * Field catalog per module for the builder's condition / field-update / date
 * pickers. Curated from the domain-event payload shapes each service publishes.
 * `type` drives the operator set and value editor the builder renders.
 */
export const MODULE_FIELDS: Record<string, Array<{ name: string; type: string; label: string }>> = {
  lead: [
    { name: 'id', type: 'string', label: 'Lead ID' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'source', type: 'string', label: 'Source' },
    { name: 'score', type: 'number', label: 'Score' },
    { name: 'ownerId', type: 'string', label: 'Owner' },
    { name: 'email', type: 'string', label: 'Email' },
    { name: 'company', type: 'string', label: 'Company' },
    { name: 'createdAt', type: 'date', label: 'Created at' },
  ],
  contact: [
    { name: 'id', type: 'string', label: 'Contact ID' },
    { name: 'email', type: 'string', label: 'Email' },
    { name: 'ownerId', type: 'string', label: 'Owner' },
    { name: 'accountId', type: 'string', label: 'Account' },
    { name: 'lifecycleStage', type: 'string', label: 'Lifecycle stage' },
  ],
  account: [
    { name: 'id', type: 'string', label: 'Account ID' },
    { name: 'name', type: 'string', label: 'Name' },
    { name: 'ownerId', type: 'string', label: 'Owner' },
    { name: 'industry', type: 'string', label: 'Industry' },
    { name: 'annualRevenue', type: 'number', label: 'Annual revenue' },
    { name: 'tier', type: 'string', label: 'Tier' },
  ],
  deal: [
    { name: 'id', type: 'string', label: 'Deal ID' },
    { name: 'name', type: 'string', label: 'Name' },
    { name: 'amount', type: 'number', label: 'Amount' },
    { name: 'stage', type: 'string', label: 'Stage' },
    { name: 'stageId', type: 'string', label: 'Stage ID' },
    { name: 'probability', type: 'number', label: 'Probability' },
    { name: 'ownerId', type: 'string', label: 'Owner' },
    { name: 'expectedCloseDate', type: 'date', label: 'Expected close date' },
    { name: 'closedAt', type: 'date', label: 'Closed at' },
  ],
  activity: [
    { name: 'id', type: 'string', label: 'Activity ID' },
    { name: 'type', type: 'string', label: 'Type' },
    { name: 'dueDate', type: 'date', label: 'Due date' },
    { name: 'ownerId', type: 'string', label: 'Owner' },
    { name: 'status', type: 'string', label: 'Status' },
  ],
  quote: [
    { name: 'id', type: 'string', label: 'Quote ID' },
    { name: 'total', type: 'number', label: 'Total' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'ownerId', type: 'string', label: 'Owner' },
    { name: 'expiresAt', type: 'date', label: 'Expires at' },
    { name: 'validUntil', type: 'date', label: 'Valid until' },
  ],
  rfq: [
    { name: 'id', type: 'string', label: 'RFQ ID' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'ownerId', type: 'string', label: 'Owner' },
    { name: 'dueDate', type: 'date', label: 'Due date' },
  ],
  invoice: [
    { name: 'id', type: 'string', label: 'Invoice ID' },
    { name: 'amount', type: 'number', label: 'Amount' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'dueDate', type: 'date', label: 'Due date' },
  ],
  payment: [
    { name: 'id', type: 'string', label: 'Payment ID' },
    { name: 'amount', type: 'number', label: 'Amount' },
    { name: 'invoiceId', type: 'string', label: 'Invoice' },
  ],
  contract: [
    { name: 'id', type: 'string', label: 'Contract ID' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'endDate', type: 'date', label: 'End date' },
    { name: 'renewalDate', type: 'date', label: 'Renewal date' },
  ],
  subscription: [
    { name: 'id', type: 'string', label: 'Subscription ID' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'mrr', type: 'number', label: 'MRR' },
    { name: 'renewalDate', type: 'date', label: 'Renewal date' },
  ],
  commission: [
    { name: 'id', type: 'string', label: 'Commission ID' },
    { name: 'amount', type: 'number', label: 'Amount' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'ownerId', type: 'string', label: 'Owner' },
  ],
  ticket: [
    { name: 'id', type: 'string', label: 'Ticket ID' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'priority', type: 'string', label: 'Priority' },
    { name: 'ownerId', type: 'string', label: 'Owner / assignee' },
    { name: 'slaDueAt', type: 'date', label: 'SLA due at' },
  ],
  campaign: [
    { name: 'id', type: 'string', label: 'Campaign ID' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'type', type: 'string', label: 'Type' },
    { name: 'startDate', type: 'date', label: 'Start date' },
    { name: 'endDate', type: 'date', label: 'End date' },
  ],
  approval: [
    { name: 'id', type: 'string', label: 'Approval ID' },
    { name: 'status', type: 'string', label: 'Status' },
    { name: 'requesterId', type: 'string', label: 'Requester' },
  ],
  sla: [
    { name: 'id', type: 'string', label: 'SLA ID' },
    { name: 'entityId', type: 'string', label: 'Entity ID' },
    { name: 'entityType', type: 'string', label: 'Entity type' },
  ],
};

/**
 * Everything a visual (Zoho-style) rule builder needs to render: modules with
 * their trigger events + field lists, the trigger TYPES, the operator set, and the
 * action types — plus the delay units / date directions the scheduled + date-time
 * builders offer.
 */
export function buildBuilderMeta() {
  return {
    modules: Object.entries(AUTOMATION_MODULES).map(([module, triggerEvents]) => ({
      module,
      triggerEvents,
      fields: MODULE_FIELDS[module] ?? [{ name: 'id', type: 'string', label: 'ID' }],
    })),
    triggerTypes: TRIGGER_TYPES,
    operators: SUPPORTED_OPERATORS,
    actionTypes: SUPPORTED_ACTION_TYPES,
    delayUnits: DELAY_UNITS,
    dateDirections: DATE_DIRECTIONS,
  };
}

// ─── CRUD + execution service ───────────────────────────────────────────────

/** A time-delayed action authored on a rule: fire `delay` after the trigger. */
export interface ScheduledActionInput {
  delay: { value: number; unit: 'minutes' | 'hours' | 'days' };
  action: AutomationAction;
}

/** A date-relative trigger authored on a rule (fire vs a record date field). */
export interface DateTriggerInput {
  dateField: string;
  offset: number;
  unit?: 'minutes' | 'hours' | 'days';
  direction?: 'before' | 'after';
  isActive?: boolean;
}

export interface AutomationRuleInput {
  name: string;
  description?: string;
  module: string;
  triggerEvent: string;
  triggerType?: 'record_action' | 'field_update' | 'date_time' | 'scheduled' | 'schedule';
  triggerConfig?: Record<string, unknown>;
  conditions?: RuleCondition[];
  actions?: AutomationAction[];
  scheduledActions?: ScheduledActionInput[];
  dateTriggers?: DateTriggerInput[];
  isActive?: boolean;
}

/** Field-level snapshot of a rule (conditions + actions + meta) for versioning. */
function ruleSnapshot(rule: {
  name: string;
  description: string | null;
  module: string;
  triggerEvent: string;
  triggerType?: string;
  triggerConfig?: unknown;
  conditions: unknown;
  actions: unknown;
  scheduledActions?: unknown;
  isActive: boolean;
}) {
  return {
    name: rule.name,
    description: rule.description ?? null,
    module: rule.module,
    triggerEvent: rule.triggerEvent,
    triggerType: rule.triggerType ?? 'record_action',
    triggerConfig: rule.triggerConfig ?? {},
    conditions: rule.conditions,
    actions: rule.actions,
    scheduledActions: rule.scheduledActions ?? [],
    isActive: rule.isActive,
  };
}

export function createAutomationRulesService(
  prisma: WorkflowPrisma,
  producer?: NotificationProducer,
  opts?: { logger?: { warn: (obj: unknown, msg?: string) => void } }
) {
  /** Readable per-run timeline (see services/run-log.ts). Best-effort, never throws. */
  const runLog: RunLog = createRunLog(prisma as never, { logger: opts?.logger });

  /** Append one entry to a rule run's readable log. */
  function logRun(
    tenantId: string,
    runId: string,
    level: 'INFO' | 'WARN' | 'ERROR',
    step: string,
    message: string,
    extra?: { data?: unknown; durationMs?: number; error?: string }
  ): Promise<void> {
    return runLog.write({
      tenantId,
      runKind: 'automation_rule_run',
      runId,
      level,
      step,
      message,
      data: extra?.data,
      durationMs: extra?.durationMs,
      error: extra?.error,
    });
  }

  /** Append a monotonic version snapshot of `rule` within a transaction. */
  async function writeVersion(
    tx: {
      automationRuleVersion: {
        findFirst: (args: unknown) => Promise<{ version: number } | null>;
        create: (args: unknown) => Promise<unknown>;
      };
    },
    rule: Parameters<typeof ruleSnapshot>[0] & { id: string; tenantId: string },
    createdBy: string,
    reason: string
  ): Promise<number> {
    const last = await tx.automationRuleVersion.findFirst({
      where: { ruleId: rule.id },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const version = (last?.version ?? 0) + 1;
    await tx.automationRuleVersion.create({
      data: {
        tenantId: rule.tenantId,
        ruleId: rule.id,
        version,
        snapshot: ruleSnapshot(rule) as object,
        reason,
        createdBy,
      },
    });
    return version;
  }

  return {
    async list(
      tenantId: string,
      filters: { module?: string; triggerEvent?: string; isActive?: boolean }
    ) {
      return prisma.automationRule.findMany({
        where: {
          tenantId,
          ...(filters.module ? { module: filters.module } : {}),
          ...(filters.triggerEvent ? { triggerEvent: filters.triggerEvent } : {}),
          ...(filters.isActive !== undefined ? { isActive: filters.isActive } : {}),
        },
        orderBy: { createdAt: 'desc' },
      });
    },

    async get(tenantId: string, id: string) {
      const row = await prisma.automationRule.findFirst({
        where: { id, tenantId },
        include: { dateTriggers: { orderBy: { createdAt: 'asc' } } },
      });
      if (!row) throw new NotFoundError('Automation rule not found');
      return row;
    },

    async create(tenantId: string, createdBy: string, data: AutomationRuleInput) {
      // A recurring-schedule rule is validated here, not only in the route, so the
      // scheduler can never pick up a rule with an unusable cron expression.
      const scheduleCheck = validateScheduledRule({
        triggerType: data.triggerType,
        triggerConfig: data.triggerConfig,
        conditions: data.conditions,
        actions: data.actions,
      });
      if (scheduleCheck.errors.length > 0) {
        throw new BusinessRuleError(scheduleCheck.errors.join(' '), { errors: scheduleCheck.errors });
      }

      // Rule + its first version (v1) written atomically so history always exists.
      const created = await prisma.$transaction(async (tx: any) => {
        const rule = await tx.automationRule.create({
          data: {
            tenantId,
            createdBy,
            name: data.name,
            description: data.description,
            module: data.module,
            triggerEvent: data.triggerEvent,
            triggerType: data.triggerType ?? 'record_action',
            triggerConfig: (data.triggerConfig ?? {}) as object,
            conditions: (data.conditions ?? []) as object,
            actions: (data.actions ?? []) as object,
            scheduledActions: (data.scheduledActions ?? []) as object,
            isActive: data.isActive ?? true,
            nextRunAt: scheduleCheck.nextRunAt ?? null,
          },
        });
        if (data.dateTriggers && data.dateTriggers.length > 0) {
          await tx.dateBasedTrigger.createMany({
            data: data.dateTriggers.map((t) => ({
              tenantId,
              ruleId: rule.id,
              module: data.module,
              dateField: t.dateField,
              offset: Math.max(0, Math.floor(t.offset ?? 0)),
              unit: t.unit ?? 'days',
              direction: t.direction ?? 'before',
              isActive: t.isActive ?? true,
            })),
          });
        }
        await writeVersion(tx, rule, createdBy, 'create');
        return rule;
      });
      return this.get(tenantId, created.id);
    },

    async update(
      tenantId: string,
      id: string,
      data: Partial<AutomationRuleInput>,
      actor = 'system'
    ) {
      const existing = await this.get(tenantId, id);

      // Validate the rule as it will exist AFTER this patch: a PATCH that only
      // changes the cron still has to be checked against the stored triggerType,
      // and switching a rule TO 'schedule' has to be checked against its stored
      // conditions.
      const nextTriggerType = data.triggerType ?? (existing.triggerType as string);
      const scheduleCheck = validateScheduledRule({
        triggerType: nextTriggerType,
        triggerConfig: data.triggerConfig ?? existing.triggerConfig,
        conditions: data.conditions ?? existing.conditions,
        actions: data.actions ?? existing.actions,
      });
      if (scheduleCheck.errors.length > 0) {
        throw new BusinessRuleError(scheduleCheck.errors.join(' '), { errors: scheduleCheck.errors });
      }
      // nextRunAt is recomputed whenever the schedule changes, and cleared when a
      // rule stops being schedule-driven, so the scheduler never fires a stale one.
      const nextRunAtUpdate =
        nextTriggerType === 'schedule'
          ? { nextRunAt: scheduleCheck.nextRunAt ?? null }
          : data.triggerType !== undefined || data.triggerConfig !== undefined
            ? { nextRunAt: null }
            : {};

      // Update the rule and snapshot the resulting state (AU-3 versioning) so the
      // pre-edit state remains recoverable via rollback.
      const updated = await prisma.$transaction(async (tx: any) => {
        const rule = await tx.automationRule.update({
          where: { id },
          data: {
            ...(data.name !== undefined ? { name: data.name } : {}),
            ...(data.description !== undefined ? { description: data.description } : {}),
            ...(data.module !== undefined ? { module: data.module } : {}),
            ...(data.triggerEvent !== undefined ? { triggerEvent: data.triggerEvent } : {}),
            ...(data.triggerType !== undefined ? { triggerType: data.triggerType } : {}),
            ...(data.triggerConfig !== undefined ? { triggerConfig: data.triggerConfig as object } : {}),
            ...(data.conditions !== undefined ? { conditions: data.conditions as object } : {}),
            ...(data.actions !== undefined ? { actions: data.actions as object } : {}),
            ...(data.scheduledActions !== undefined ? { scheduledActions: data.scheduledActions as object } : {}),
            ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            ...nextRunAtUpdate,
          },
        });
        // Date triggers are authored as part of the rule: replace the whole set
        // when supplied so the visual builder can add/remove anchors idempotently.
        if (data.dateTriggers !== undefined) {
          await tx.dateBasedTrigger.deleteMany({ where: { ruleId: id } });
          if (data.dateTriggers.length > 0) {
            await tx.dateBasedTrigger.createMany({
              data: data.dateTriggers.map((t) => ({
                tenantId,
                ruleId: id,
                module: data.module ?? rule.module,
                dateField: t.dateField,
                offset: Math.max(0, Math.floor(t.offset ?? 0)),
                unit: t.unit ?? 'days',
                direction: t.direction ?? 'before',
                isActive: t.isActive ?? true,
              })),
            });
          }
        }
        await writeVersion(tx, rule, actor, 'update');
        return rule;
      });
      return this.get(tenantId, updated.id);
    },

    /** List a rule's version history (newest first). */
    async listVersions(tenantId: string, id: string) {
      await this.get(tenantId, id);
      return prisma.automationRuleVersion.findMany({
        where: { tenantId, ruleId: id },
        orderBy: { version: 'desc' },
      });
    },

    /** Fetch a single version snapshot by version number. */
    async getVersion(tenantId: string, id: string, version: number) {
      await this.get(tenantId, id);
      const row = await prisma.automationRuleVersion.findFirst({
        where: { tenantId, ruleId: id, version },
      });
      if (!row) throw new NotFoundError(`Version ${version} not found for rule`);
      return row;
    },

    /**
     * Restore a prior version's snapshot (AU-3 rollback). The *current* state is
     * snapshotted first (reason 'pre-rollback') so nothing is lost, then the rule
     * is patched to the target snapshot and that restored state is itself recorded
     * as a new version (reason 'rollback:<v>'). All atomic.
     */
    async rollback(tenantId: string, id: string, version: number, actor = 'system') {
      const current = await this.get(tenantId, id);
      const target = await prisma.automationRuleVersion.findFirst({
        where: { tenantId, ruleId: id, version },
      });
      if (!target) throw new NotFoundError(`Version ${version} not found for rule`);
      const snap = target.snapshot as ReturnType<typeof ruleSnapshot>;

      return prisma.$transaction(async (tx: any) => {
        // 1) preserve the pre-rollback state
        await writeVersion(tx, current, actor, 'pre-rollback');
        // 2) restore the target snapshot's authored fields
        const rule = await tx.automationRule.update({
          where: { id },
          data: {
            name: snap.name,
            description: snap.description,
            module: snap.module,
            triggerEvent: snap.triggerEvent,
            triggerType: snap.triggerType ?? 'record_action',
            triggerConfig: (snap.triggerConfig ?? {}) as object,
            conditions: snap.conditions as object,
            actions: snap.actions as object,
            scheduledActions: (snap.scheduledActions ?? []) as object,
            isActive: snap.isActive,
          },
        });
        // 3) record the restored state as its own version
        const newVersion = await writeVersion(tx, rule, actor, `rollback:${version}`);
        return { rule, restoredFrom: version, newVersion };
      });
    },

    /**
     * Dry-run a rule against a supplied sample payload (AU-3). Evaluates each
     * condition (reporting per-condition + overall match) and, if matched,
     * *simulates* every action — resolving its target URL/body/event WITHOUT any
     * side effect. Never touches the run log or idempotency guard.
     */
    async test(
      tenantId: string,
      id: string,
      samplePayload: Record<string, unknown>
    ) {
      const rule = await this.get(tenantId, id);
      const conditionsArr = Array.isArray(rule.conditions)
        ? (rule.conditions as unknown as RuleCondition[])
        : [];
      const conditionResults = conditionsArr.map((c) => ({
        condition: c,
        matched:
          !c || typeof c.field !== 'string' || typeof c.operator !== 'string'
            ? true
            : evaluateCondition(c, samplePayload),
      }));
      const matched = conditionResults.every((c) => c.matched)
        && (rule.triggerType !== 'field_update' || matchesFieldUpdate(rule.triggerConfig, samplePayload));

      const actions = Array.isArray(rule.actions) ? (rule.actions as unknown as AutomationAction[]) : [];
      // Build a simulate context: producer intentionally omitted — no publish path.
      const ctx = buildRuleExecutionContext(tenantId, rule.id, 'test', samplePayload, undefined, {
        simulate: true,
      });

      const actionResults: Array<{ index: number; type: string; wouldDo: unknown; error?: string }> = [];
      if (matched) {
        for (let i = 0; i < actions.length; i++) {
          const action = actions[i];
          if (!action || !isSupportedActionType(action.type)) {
            actionResults.push({ index: i, type: String(action?.type), wouldDo: null, error: 'unsupported action type' });
            continue;
          }
          try {
            const res = await simulateAutomationAction(action, ctx, i);
            actionResults.push({ index: i, type: action.type, wouldDo: res.output });
          } catch (err) {
            actionResults.push({
              index: i,
              type: action.type,
              wouldDo: null,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      return {
        ruleId: rule.id,
        matched,
        conditions: conditionResults,
        actions: actionResults,
        note: 'Dry-run only — no side effects were performed and no run was recorded.',
      };
    },

    async remove(tenantId: string, id: string) {
      await this.get(tenantId, id);
      await prisma.automationRule.delete({ where: { id } });
      return { id };
    },

    async toggle(tenantId: string, id: string) {
      const row = await this.get(tenantId, id);
      return prisma.automationRule.update({
        where: { id },
        data: { isActive: !row.isActive },
      });
    },

    async listRuns(tenantId: string, id: string, limit = 50) {
      await this.get(tenantId, id);
      return prisma.automationRuleRun.findMany({
        where: { tenantId, ruleId: id },
        orderBy: { ranAt: 'desc' },
        take: limit,
      });
    },

    /**
     * Core evaluation entrypoint — invoked by the Kafka automation consumer for
     * every relevant domain event. Loads active rules matching
     * (tenantId, module, triggerEvent), evaluates conditions, and executes the
     * actions of every match.
     *
     * Semantics:
     *   - Fail-open PER RULE: a permanently-failing rule (4xx/bad config) never
     *     blocks the others; the failure is recorded on its run row.
     *   - THROWS `AutomationProcessingError` at the end if ANY matched rule hit a
     *     *transient* failure, so the consumer's retry+DLQ machinery retains the
     *     event for replay (AU-4). "No rule matched" ⇒ returns normally (drop).
     *   - Idempotent per (ruleId, eventId), but a prior FAILED run (0 actions
     *     succeeded) is retried — safe, because nothing succeeded so no side effect
     *     is duplicated. SUCCESS/PARTIAL/RUNNING are never re-run.
     *   - Loop guard (AU-5): refuses execution when the event's causationDepth has
     *     reached the limit, and applies a per-tenant execution rate cap.
     */
    async handleEvent(input: {
      tenantId: string;
      module: string;
      triggerEvent: string;
      eventId: string;
      payload: Record<string, unknown>;
      causationDepth?: number;
      rootEventId?: string;
      /** Who this run acts as. Omitted for a domain-event trigger (the platform). */
      actor?: ExecutionActor;
    }): Promise<void> {
      const causationDepth = input.causationDepth ?? 0;
      const rootEventId = input.rootEventId ?? input.eventId;

      const rules = await prisma.automationRule.findMany({
        where: {
          tenantId: input.tenantId,
          module: input.module,
          triggerEvent: input.triggerEvent,
          isActive: true,
        },
        include: { dateTriggers: { where: { isActive: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      if (rules.length === 0) return; // no rule matched — fine, drop

      // AU-5 loop guard: a mutation-triggered cascade that reached the depth limit
      // is refused wholesale. Record SKIPPED runs for audit + emit one signal.
      if (causationDepth >= MAX_CAUSATION_DEPTH) {
        console.warn(
          `[automation] loop guard tripped: ${input.triggerEvent} depth ${causationDepth} >= ${MAX_CAUSATION_DEPTH} (root ${rootEventId}, tenant ${input.tenantId})`
        );
        for (const rule of rules) {
          if (!evaluateConditions(rule.conditions, input.payload)) continue;
          const skippedRunId = await this.recordSkip(
            input.tenantId,
            rule.id,
            input.eventId,
            `loop_guard: depth ${causationDepth} >= ${MAX_CAUSATION_DEPTH}`
          );
          if (skippedRunId) {
            await logRun(
              input.tenantId,
              skippedRunId,
              'WARN',
              'loop_guard',
              `Not run: this event is ${causationDepth} steps into a chain started by ${rootEventId}, and the limit is ${MAX_CAUSATION_DEPTH}. This is the guard that stops a rule from re-triggering itself.`,
              { data: { triggerEvent: input.triggerEvent, causationDepth, rootEventId } }
            );
          }
        }
        await this.emitSignal(input.tenantId, 'automation.loop_guard.tripped', {
          triggerEvent: input.triggerEvent,
          module: input.module,
          causationDepth,
          rootEventId,
          limit: MAX_CAUSATION_DEPTH,
        });
        return;
      }

      const transientFailures: string[] = [];

      for (const rule of rules) {
        try {
          const conditionsMatch = evaluateConditions(rule.conditions, input.payload);

          // WF-DEPTH date_time triggers: never fire instantly. (Re)schedule the
          // rule's actions relative to the record's date field — or withdraw a
          // pending scheduled row when the record no longer matches / the date was
          // cleared. Then move on (nothing runs synchronously for this rule).
          if (rule.triggerType === 'date_time') {
            await scheduleDateTriggers(prisma, {
              tenantId: input.tenantId,
              module: input.module,
              eventId: input.eventId,
              rule: rule as never,
              payload: input.payload,
              conditionsMatch,
            }).catch((err) =>
              console.error(`[automation] scheduleDateTriggers failed for rule ${rule.id}:`, err)
            );
            continue;
          }

          if (!conditionsMatch) continue;

          // WF-DEPTH field_update triggers: additionally require the configured
          // field to have changed to/from the target value on this event.
          if (rule.triggerType === 'field_update' && !matchesFieldUpdate(rule.triggerConfig, input.payload)) {
            continue;
          }

          // AU-5 per-tenant rate cap. Over budget ⇒ skip (recorded), never DLQ.
          if (!tryAcquireTenantBudget(input.tenantId)) {
            console.warn(`[automation] tenant ${input.tenantId} rate cap hit — skipping rule ${rule.id}`);
            const skippedRunId = await this.recordSkip(input.tenantId, rule.id, input.eventId, 'rate_cap');
            if (skippedRunId) {
              await logRun(
                input.tenantId,
                skippedRunId,
                'WARN',
                'rate_cap',
                `Not run: this tenant has already run ${TENANT_RATE_MAX} rule actions in the last ${Math.round(TENANT_RATE_WINDOW_MS / 1000)} seconds.`,
                { data: { triggerEvent: input.triggerEvent, limit: TENANT_RATE_MAX } }
              );
            }
            await this.emitSignal(input.tenantId, 'automation.rate_cap.tripped', {
              ruleId: rule.id,
              triggerEvent: input.triggerEvent,
              limit: TENANT_RATE_MAX,
              windowMs: TENANT_RATE_WINDOW_MS,
            });
            continue;
          }

          // Idempotency guard with retry-of-FAILED. Claim (ruleId, eventId):
          //   - existing SUCCESS/PARTIAL/RUNNING → skip (done / in-flight).
          //   - existing FAILED → reset to RUNNING and retry (no side effect was
          //     committed, so replay is safe).
          //   - none → create RUNNING (a create race → skip).
          const existing = await prisma.automationRuleRun.findUnique({
            where: { ruleId_eventId: { ruleId: rule.id, eventId: input.eventId } },
          });
          let runId: string;
          if (existing) {
            if (existing.status !== 'FAILED') continue; // terminal or in-flight
            await prisma.automationRuleRun.update({
              where: { id: existing.id },
              data: { status: 'RUNNING', error: null },
            });
            runId = existing.id;
          } else {
            try {
              const run = await prisma.automationRuleRun.create({
                data: { tenantId: input.tenantId, ruleId: rule.id, eventId: input.eventId, status: 'RUNNING' },
              });
              runId = run.id;
            } catch {
              continue; // concurrent create won the claim
            }
          }

          // Record WHY this rule fired, condition by condition. This is the entry
          // an operator reads to answer "why did my rule run on this record?".
          const conditionList = Array.isArray(rule.conditions)
            ? (rule.conditions as unknown as RuleCondition[])
            : [];
          const conditionDetail = conditionList.map((c) => ({
            field: c?.field,
            operator: c?.operator,
            value: c?.value,
            matched: evaluateCondition(c, input.payload),
          }));
          await logRun(
            input.tenantId,
            runId,
            'INFO',
            'conditions',
            conditionList.length === 0
              ? 'No conditions to check, so the rule applies to every matching event.'
              : `Matched all ${conditionList.length} condition${conditionList.length === 1 ? '' : 's'}.`,
            { data: { triggerEvent: input.triggerEvent, conditions: conditionDetail } }
          );

          const outcome = await this.executeRule(
            rule.id,
            runId,
            input.tenantId,
            input.eventId,
            rule.actions,
            input.payload,
            causationDepth,
            rootEventId,
            input.actor,
            input.module
          );
          if (outcome.hadTransientFailure) {
            transientFailures.push(rule.id);
          }

          // WF-DEPTH: queue the rule's time-delayed follow-up actions (fire N
          // minutes/hours/days later). Best-effort — a scheduling failure never
          // fails the instant run or DLQs the event.
          await enqueueDelayedActions(prisma, {
            tenantId: input.tenantId,
            module: input.module,
            eventId: input.eventId,
            rule: rule as never,
            payload: input.payload,
          }).catch((err) =>
            console.error(`[automation] enqueueDelayedActions failed for rule ${rule.id}:`, err)
          );
        } catch (err) {
          // An unexpected error (e.g. DB fault) around a single rule is transient
          // — record it so the whole event is retained for replay.
          transientFailures.push(rule.id);
          console.error(`[automation] rule ${rule.id} errored on ${input.triggerEvent}:`, err);
        }
      }

      if (transientFailures.length > 0) {
        throw new AutomationProcessingError(
          `Transient automation failures for ${transientFailures.length} rule(s) on ${input.triggerEvent}`,
          transientFailures
        );
      }
    },

    /** Record a non-executed outcome (loop guard / rate cap) for audit. Best-effort. Returns the run row id. */
    async recordSkip(tenantId: string, ruleId: string, eventId: string, reason: string): Promise<string | null> {
      try {
        const row = await prisma.automationRuleRun.upsert({
          where: { ruleId_eventId: { ruleId, eventId } },
          create: { tenantId, ruleId, eventId, status: 'SKIPPED', error: reason },
          update: {}, // never override a real outcome for the same (rule,event)
        });
        return row?.id ?? null;
      } catch (err) {
        console.error(`[automation] recordSkip failed for rule ${ruleId}:`, err);
        return null;
      }
    },

    /** Emit an observability signal on the workflows topic. Best-effort. */
    async emitSignal(tenantId: string, type: string, payload: Record<string, unknown>): Promise<void> {
      if (!producer) return;
      try {
        await producer.publish(TOPICS.WORKFLOWS, { type, tenantId, payload });
      } catch (err) {
        console.error(`[automation] emitSignal ${type} failed:`, err);
      }
    },

    /**
     * Execute a matched rule's actions sequentially and finalise its run row.
     * Returns whether any action failed *transiently* (→ event retained for DLQ).
     *
     * Every action is authorized before it runs (engine/authorization.ts) and every
     * outcome — allowed, refused, failed — lands in the run's readable log.
     */
    async executeRule(
      ruleId: string,
      runId: string,
      tenantId: string,
      eventId: string,
      actionsJson: unknown,
      payload: Record<string, unknown>,
      causationDepth = 0,
      rootEventId?: string,
      actor?: ExecutionActor,
      module?: string
    ): Promise<{ status: string; hadTransientFailure: boolean }> {
      // Tenant boundary, checked before any effect: if the payload claims a
      // different tenant than the run is bound to, refuse the whole run loudly
      // rather than writing into the wrong tenant.
      if (typeof payload.tenantId === 'string') {
        assertSameTenant(tenantId, payload.tenantId);
      }

      const actions = Array.isArray(actionsJson) ? (actionsJson as AutomationAction[]) : [];
      const ctx = buildRuleExecutionContext(tenantId, ruleId, eventId, payload, producer, {
        causationDepth,
        rootEventId: rootEventId ?? eventId,
        actor,
      });
      const errors: string[] = [];
      let executed = 0;
      let hadTransientFailure = false;

      await logRun(
        tenantId,
        runId,
        'INFO',
        'start',
        `Run started with ${actions.length} action${actions.length === 1 ? '' : 's'}.`,
        {
          data: {
            eventId,
            module,
            causationDepth,
            actor: actor ? `${actor.kind}:${actor.userId ?? 'service'}` : 'service',
          },
        }
      );

      for (let i = 0; i < actions.length; i++) {
        const action = actions[i];
        const step = `action[${i}]:${action?.type ?? 'unknown'}`;

        if (!action || !isSupportedActionType(action.type)) {
          const message = `Action ${i} has unsupported type "${action?.type}". It was not run.`;
          errors.push(`action[${i}]: unsupported type "${action?.type}"`); // permanent
          await logRun(tenantId, runId, 'ERROR', step, message, { error: 'unsupported_action_type' });
          continue;
        }

        // Role boundary: refuse before the effect, and say why in the log.
        const decision = authorizeAction({ actionType: action.type, module, actor });
        if (!decision.allowed) {
          errors.push(`action[${i}] (${action.type}): ${decision.reason}`);
          await logRun(tenantId, runId, 'WARN', step, decision.reason, {
            data: { permission: decision.permission },
          });
          continue;
        }

        const startedAt = Date.now();
        try {
          const result = await executeAutomationAction(action, ctx, i);
          executed++;
          await logRun(tenantId, runId, 'INFO', step, 'Action completed.', {
            data: result.output,
            durationMs: Date.now() - startedAt,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push(`action[${i}] (${action.type}): ${message}`);
          if (isTransientError(err)) hadTransientFailure = true;
          await logRun(tenantId, runId, 'ERROR', step, 'Action failed.', {
            durationMs: Date.now() - startedAt,
            error: message,
          });
        }
      }

      const status =
        errors.length === 0 ? 'SUCCESS' : executed > 0 ? 'PARTIAL' : 'FAILED';

      await logRun(
        tenantId,
        runId,
        status === 'SUCCESS' ? 'INFO' : 'ERROR',
        'finish',
        `Run finished: ${status}. ${executed} of ${actions.length} actions ran${errors.length ? `; ${errors.length} problem(s)` : ''}.`,
        { error: errors.length ? errors.join('; ') : undefined }
      );

      // Callback form: on the tenant-scoped client an array of delegate calls
      // commits each element before the batch is rejected (A10).
      await prisma.$transaction(async (tx) => {
        await tx.automationRuleRun.update({
          where: { id: runId },
          data: { status, error: errors.length ? errors.join('; ').slice(0, 2000) : null },
        });
        await tx.automationRule.update({
          where: { id: ruleId },
          data: { runCount: { increment: 1 }, lastRunAt: new Date() },
        });
      });

      return { status, hadTransientFailure };
    },

    /**
     * Fire one occurrence of a recurring-schedule rule.
     *
     * Called by the scheduler (services/rule-scheduler.ts) for a rule whose
     * `nextRunAt` is due. Idempotent per (rule, scheduled occurrence): the run's
     * `eventId` is derived from the scheduled instant, so a restart or a second
     * replica re-claiming the same occurrence cannot double-run it.
     *
     * A scheduled rule has no record behind it, so it carries no conditions — a
     * rule that somehow has them is skipped with a logged reason rather than
     * evaluated against an empty payload (which would silently never fire).
     */
    async runScheduledFiring(
      tenantId: string,
      ruleId: string,
      scheduledAt: Date,
      opts?: { actor?: ExecutionActor }
    ): Promise<{ fired: boolean; status?: string; reason?: string }> {
      const rule = await prisma.automationRule.findFirst({ where: { id: ruleId, tenantId } });
      if (!rule) return { fired: false, reason: 'rule_not_found' };
      if (!rule.isActive) return { fired: false, reason: 'rule_inactive' };
      if (rule.triggerType !== 'schedule') return { fired: false, reason: 'not_a_schedule_rule' };

      const eventId = `schedule:${rule.id}:${scheduledAt.toISOString()}`;
      const existing = await prisma.automationRuleRun.findUnique({
        where: { ruleId_eventId: { ruleId: rule.id, eventId } },
      });
      let runId: string;
      if (existing) {
        if (existing.status !== 'FAILED') return { fired: false, reason: 'already_ran' };
        await prisma.automationRuleRun.update({
          where: { id: existing.id },
          data: { status: 'RUNNING', error: null },
        });
        runId = existing.id;
      } else {
        try {
          const run = await prisma.automationRuleRun.create({
            data: {
              tenantId,
              ruleId: rule.id,
              eventId,
              status: 'RUNNING',
              triggerKind: 'schedule',
            } as never,
          });
          runId = run.id;
        } catch {
          return { fired: false, reason: 'claim_lost' };
        }
      }

      const conditions = Array.isArray(rule.conditions)
        ? (rule.conditions as unknown as RuleCondition[])
        : [];
      if (conditions.length > 0) {
        const reason =
          'A scheduled rule cannot evaluate record conditions (there is no record). Nothing was run; remove the conditions or use a record trigger.';
        await logRun(tenantId, runId, 'WARN', 'conditions', reason, {
          data: { scheduledAt: scheduledAt.toISOString(), conditions: conditions.length },
        });
        await prisma.automationRuleRun.update({
          where: { id: runId },
          data: { status: 'SKIPPED', error: 'scheduled_rule_has_conditions' },
        });
        return { fired: false, status: 'SKIPPED', reason: 'scheduled_rule_has_conditions' };
      }

      const payload: Record<string, unknown> = {
        tenantId,
        ruleId: rule.id,
        ruleName: rule.name,
        module: rule.module,
        triggerEvent: 'schedule',
        scheduledAt: scheduledAt.toISOString(),
      };

      const outcome = await this.executeRule(
        rule.id,
        runId,
        tenantId,
        eventId,
        rule.actions,
        payload,
        0,
        eventId,
        opts?.actor,
        rule.module
      );

      // Delayed follow-ups are relative to this firing, same as an event trigger.
      await enqueueDelayedActions(prisma, {
        tenantId,
        module: rule.module,
        eventId,
        rule: rule as never,
        payload,
      }).catch((err) => console.error(`[automation] enqueueDelayedActions failed for scheduled rule ${rule.id}:`, err));

      return { fired: true, status: outcome.status };
    },
  };
}

export type AutomationRulesService = ReturnType<typeof createAutomationRulesService>;
