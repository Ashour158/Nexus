import { AUTOMATION_MODULES, MODULE_FIELDS, SUPPORTED_OPERATORS } from './automation-rules.service.js';
import { SUPPORTED_ACTION_TYPES } from '../engine/automation-actions.js';
import { previewSchedule, validateScheduledRule } from './rule-schedule.js';

/**
 * Plain-language description and validation for the rule builder.
 *
 * The builder is used by admins, not developers, so it never asks them to read
 * JSON. Two functions do the heavy lifting:
 *
 *   describeRule — turns the authored shape into sentences: "When a deal is
 *     updated, if Amount is greater than 10,000, send a notification to the deal
 *     owner." This is the review step before Save, and it is also what the run
 *     log shows at the top of a firing.
 *
 *   validateRuleDraft — returns field-level, human sentences for anything the
 *     engine would refuse or silently ignore. Every message names the field it
 *     belongs to so the form can point at it.
 */

export interface DescribeInput {
  name?: string;
  module?: string;
  triggerEvent?: string;
  triggerType?: string;
  triggerConfig?: Record<string, unknown>;
  conditions?: Array<{ field?: string; operator?: string; value?: unknown }>;
  actions?: Array<{ type?: string; config?: Record<string, unknown> }>;
  scheduledActions?: Array<{
    delay?: { value?: number; unit?: string };
    action?: { type?: string; config?: Record<string, unknown> };
  }>;
  dateTriggers?: Array<{ dateField?: string; offset?: number; unit?: string; direction?: string }>;
  isActive?: boolean;
}

export interface RuleDescription {
  summary: string;
  when: string;
  conditions: string[];
  actions: string[];
  warnings: string[];
}

const OPERATOR_PHRASES: Record<string, string> = {
  eq: 'is',
  neq: 'is not',
  gt: 'is greater than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
  contains: 'contains',
  not_contains: 'does not contain',
  starts_with: 'starts with',
  ends_with: 'ends with',
  in: 'is one of',
  not_in: 'is not one of',
  exists: 'is set',
  not_exists: 'is not set',
  is_empty: 'is empty',
  is_not_empty: 'is not empty',
};

/** Human label for a field, falling back to the raw name. */
export function fieldLabel(module: string | undefined, field: string): string {
  const known = module ? MODULE_FIELDS[module]?.find((f) => f.name === field) : undefined;
  return known?.label ?? field;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return 'empty';
  if (Array.isArray(value)) return value.map((v) => formatValue(v)).join(', ');
  if (typeof value === 'string') return `"${value}"`;
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') return value.toLocaleString('en-US');
  return String(value);
}

/** `Amount is greater than 10,000` */
export function describeCondition(
  module: string | undefined,
  condition: { field?: string; operator?: string; value?: unknown }
): string {
  const field = condition.field ? fieldLabel(module, condition.field) : 'an unnamed field';
  const operator = condition.operator ?? '';
  const phrase = OPERATOR_PHRASES[operator] ?? `has unknown operator "${operator}"`;
  const needsValue = !['exists', 'not_exists', 'is_empty', 'is_not_empty'].includes(operator);
  return needsValue ? `${field} ${phrase} ${formatValue(condition.value)}` : `${field} ${phrase}`;
}

const EVENT_PHRASES: Record<string, string> = {
  created: 'is created',
  updated: 'is updated',
  deleted: 'is deleted',
  archived: 'is archived',
  restored: 'is restored',
  merged: 'is merged',
  assigned: 'is assigned',
  stage_changed: 'moves to a different stage',
  won: 'is won',
  lost: 'is lost',
  reopened: 'is reopened',
  at_risk: 'is marked at risk',
  rotten: 'goes stale',
  converted: 'is converted',
  captured: 'is captured',
  completed: 'is completed',
  overdue: 'goes overdue',
  sent: 'is sent',
  accepted: 'is accepted',
  rejected: 'is rejected',
  approved: 'is approved',
  expired: 'expires',
  signed: 'is signed',
  paid: 'is paid',
  breached: 'breaches its target',
  resolved: 'is resolved',
  closed: 'is closed',
};

/** `When a deal is updated (deal.updated)` */
export function describeTrigger(input: DescribeInput): string {
  const moduleName = input.module ?? 'record';
  const triggerType = input.triggerType ?? 'record_action';

  if (triggerType === 'schedule') {
    const preview = previewSchedule(input.triggerConfig ?? {});
    // describeCron already names the timezone, so do not add it twice.
    return preview.valid
      ? (preview.description as string)
      : `On a schedule that is not valid yet: ${preview.error}`;
  }

  const eventSuffix = (input.triggerEvent ?? '').split('.')[1] ?? '';
  const eventPhrase = EVENT_PHRASES[eventSuffix] ?? `triggers "${input.triggerEvent ?? 'an event'}"`;
  const base = `When a ${moduleName} ${eventPhrase}`;

  if (triggerType === 'field_update') {
    const fieldUpdate = (input.triggerConfig as { fieldUpdate?: { field?: string; from?: unknown; to?: unknown } } | undefined)
      ?.fieldUpdate;
    if (fieldUpdate?.field) {
      const parts = [`${fieldLabel(input.module, fieldUpdate.field)} changes`];
      if (fieldUpdate.to !== undefined) parts.push(`to ${formatValue(fieldUpdate.to)}`);
      if (fieldUpdate.from !== undefined) parts.push(`from ${formatValue(fieldUpdate.from)}`);
      return `${base}, but only when ${parts.join(' ')}`;
    }
    return `${base}, but only when a specific field changes (no field chosen yet)`;
  }

  if (triggerType === 'date_time') {
    const anchors = input.dateTriggers ?? [];
    if (anchors.length === 0) return `${base}, timed against a date field (no date field chosen yet)`;
    const anchor = anchors[0];
    const unit = anchor.unit ?? 'days';
    const direction = anchor.direction ?? 'before';
    return `${base}, ${anchor.offset ?? 0} ${unit} ${direction} ${fieldLabel(input.module, anchor.dateField ?? 'a date field')}`;
  }

  if (triggerType === 'scheduled') {
    return `${base}, then runs the delayed follow-ups below`;
  }

  return base;
}

/** `Send a notification titled "Deal at risk" to the deal owner` */
export function describeAction(action: { type?: string; config?: Record<string, unknown> }): string {
  const cfg = (action.config ?? {}) as Record<string, unknown>;
  const str = (key: string): string | undefined =>
    typeof cfg[key] === 'string' && (cfg[key] as string).length > 0 ? (cfg[key] as string) : undefined;

  switch (action.type) {
    case 'SEND_NOTIFICATION':
    case 'NOTIFY': {
      const who = str('userIdField') ?? 'ownerId';
      const title = str('title');
      return `Send a notification to the record's ${who}${title ? ` titled "${title}"` : ''}`;
    }
    case 'CREATE_TASK':
      return `Create a task${str('subject') ? ` titled "${str('subject')}"` : ''} for the record's ${str('ownerIdField') ?? 'ownerId'}`;
    case 'CREATE_ACTIVITY':
      return `Log a ${str('type') ?? 'task'} activity${str('subject') ? ` titled "${str('subject')}"` : ''}`;
    case 'EMAIL':
    case 'SEND_EMAIL': {
      const to = str('to') ?? (str('toField') ? `the record's ${str('toField')}` : 'the record owner');
      return `Email ${to}${str('subject') ? ` with the subject "${str('subject')}"` : ''}`;
    }
    case 'WEBHOOK': {
      const url = str('url');
      return `Call the webhook ${url ? url : '(no URL set yet)'} with the record data`;
    }
    case 'UPDATE_FIELD':
    case 'SET_FIELD':
      return `Set ${fieldLabel(str('entity')?.toLowerCase(), str('field') ?? 'a field')} to ${formatValue(cfg.value)}`;
    case 'ASSIGN':
      return `Assign the record to ${str('userId') ?? `the user in ${str('ownerIdField') ?? 'ownerId'}`}`;
    default:
      return `Run action "${action.type ?? 'unknown'}"`;
  }
}

/** Lowercase the first letter only, so proper nouns and field names survive. */
function lowerFirst(text: string): string {
  return text.length === 0 ? text : text.charAt(0).toLowerCase() + text.slice(1);
}

/** Build the whole description the builder shows above the Save button. */
export function describeRule(input: DescribeInput): RuleDescription {
  const conditions = (input.conditions ?? []).map((c) => describeCondition(input.module, c));
  const actions = (input.actions ?? []).map((a) => describeAction(a));

  for (const delayed of input.scheduledActions ?? []) {
    const delay = delayed.delay ?? {};
    actions.push(
      `Then, ${delay.value ?? 0} ${delay.unit ?? 'minutes'} later, ${lowerFirst(describeAction(delayed.action ?? {}))}`
    );
  }

  const when = describeTrigger(input);
  const warnings: string[] = [];

  if (conditions.length === 0 && (input.triggerType ?? 'record_action') !== 'schedule') {
    warnings.push('This rule has no conditions, so it runs on every matching event.');
  }
  if (actions.length === 0) {
    warnings.push('This rule has no actions, so nothing will happen when it fires.');
  }

  const conditionText =
    conditions.length === 0
      ? ''
      : conditions.length === 1
        ? `, if ${conditions[0]},`
        : `, if all of these are true (${conditions.join('; ')}),`;

  const actionText =
    actions.length === 0
      ? 'do nothing'
      : actions.length === 1
        ? lowerFirst(actions[0])
        : `${actions.slice(0, -1).map(lowerFirst).join(', then ')} then ${lowerFirst(actions[actions.length - 1])}`;

  return {
    summary: `${when}${conditionText} ${actionText}.`.replace(/\s+/g, ' ').replace(/\s+\./g, '.'),
    when,
    conditions,
    actions,
    warnings,
  };
}

export interface RuleValidationIssue {
  /** Dotted path of the field the builder should highlight. */
  field: string;
  message: string;
}

export interface RuleValidationResult {
  valid: boolean;
  issues: RuleValidationIssue[];
}

/**
 * Validate a draft the way the engine will read it, in plain sentences.
 * Mirrors the route schema so the builder can block a bad save before it happens,
 * with a message that says what to do.
 */
export function validateRuleDraft(input: DescribeInput): RuleValidationResult {
  const issues: RuleValidationIssue[] = [];
  const triggerType = input.triggerType ?? 'record_action';

  if (!input.name || input.name.trim().length === 0) {
    issues.push({ field: 'name', message: 'Give the rule a name so people can recognise it in the list.' });
  }

  if (!input.module) {
    issues.push({ field: 'module', message: 'Choose which kind of record this rule watches.' });
  } else if (!AUTOMATION_MODULES[input.module]) {
    issues.push({
      field: 'module',
      message: `"${input.module}" is not a module this engine knows. Pick one from the list.`,
    });
  }

  if (triggerType === 'schedule') {
    const scheduleCheck = validateScheduledRule({
      triggerType,
      triggerConfig: input.triggerConfig,
      conditions: input.conditions,
      actions: input.actions,
    });
    for (const message of scheduleCheck.errors) {
      issues.push({ field: 'triggerConfig.schedule', message });
    }
  } else {
    if (!input.triggerEvent) {
      issues.push({ field: 'triggerEvent', message: 'Choose the event that starts this rule.' });
    } else if (input.module && AUTOMATION_MODULES[input.module]) {
      const allowed = AUTOMATION_MODULES[input.module];
      if (!allowed.includes(input.triggerEvent)) {
        issues.push({
          field: 'triggerEvent',
          message: `"${input.triggerEvent}" is not an event for a ${input.module}. Choose one of: ${allowed.slice(0, 6).join(', ')}…`,
        });
      }
    }
  }

  (input.conditions ?? []).forEach((condition, index) => {
    const field = `conditions[${index}]`;
    if (!condition.field) {
      issues.push({ field: `${field}.field`, message: `Condition ${index + 1} needs a field to check.` });
    }
    if (!condition.operator) {
      issues.push({ field: `${field}.operator`, message: `Condition ${index + 1} needs a comparison.` });
    } else if (!SUPPORTED_OPERATORS.includes(condition.operator as never)) {
      issues.push({
        field: `${field}.operator`,
        message: `"${condition.operator}" is not a comparison this engine supports.`,
      });
    }
    const needsValue = !['exists', 'not_exists', 'is_empty', 'is_not_empty'].includes(condition.operator ?? '');
    if (needsValue && condition.value === undefined) {
      issues.push({ field: `${field}.value`, message: `Condition ${index + 1} needs a value to compare against.` });
    }
  });

  if ((input.actions ?? []).length === 0 && (input.scheduledActions ?? []).length === 0 && (input.dateTriggers ?? []).length === 0) {
    issues.push({ field: 'actions', message: 'Add at least one action, or the rule has nothing to do.' });
  }

  (input.actions ?? []).forEach((action, index) => {
    if (!action.type) {
      issues.push({ field: `actions[${index}].type`, message: `Action ${index + 1} needs a type.` });
      return;
    }
    if (!SUPPORTED_ACTION_TYPES.includes(action.type)) {
      issues.push({
        field: `actions[${index}].type`,
        message: `"${action.type}" is not an action this engine can run.`,
      });
      return;
    }
    if (action.type === 'WEBHOOK' && !action.config?.url) {
      issues.push({ field: `actions[${index}].config.url`, message: `Action ${index + 1} needs a webhook URL.` });
    }
    if ((action.type === 'UPDATE_FIELD' || action.type === 'SET_FIELD') && !action.config?.field) {
      issues.push({ field: `actions[${index}].config.field`, message: `Action ${index + 1} needs a field to set.` });
    }
  });

  return { valid: issues.length === 0, issues };
}
