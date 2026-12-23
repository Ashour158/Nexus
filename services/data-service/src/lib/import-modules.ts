/**
 * Per-module configuration for the CSV import pipeline: which Kafka topic a
 * module's create events go to, the event `type`, and the field-level
 * validation rules applied to each mapped row.
 *
 * Kept intentionally small and additive — unknown modules fall back to a
 * permissive config so imports never hard-fail for a module we don't model.
 */
import { TOPICS, type TopicName } from '@nexus/kafka';

export type FieldType = 'string' | 'number' | 'boolean' | 'email';

export interface FieldRule {
  /** Row fails validation if this field is missing/empty. */
  required?: boolean;
  /** Coercion + format check applied to the mapped value. */
  type?: FieldType;
}

export interface ModuleConfig {
  topic: TopicName;
  /** Event type emitted for each valid row, e.g. `lead.created`. */
  eventType: string;
  /** Validation rules keyed by target field name. */
  fields: Record<string, FieldRule>;
}

const currencies = new Set(Intl.supportedValuesOf('currency'));
const customKey = /^customFields\.([a-z][a-z0-9_]{0,63})$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Known import targets. Field maps translate CSV columns to these target field
 * names before validation runs.
 */
const IMPORT_FALLBACK_EVENT = 'import.record.created';
export const CRM_IMPORT_MODULES = ['leads', 'contacts', 'accounts', 'deals', 'tasks', 'activities'] as const;
const activityFields = {
  subject: { required: true }, accountId: { required: true },
  description: {}, dueDate: {}, priority: {},
};

export const MODULE_CONFIGS: Record<string, ModuleConfig> = {
  tasks: { topic: TOPICS.ACTIVITIES, eventType: 'activity.created', fields: activityFields },
  activities: { topic: TOPICS.ACTIVITIES, eventType: 'activity.created', fields: { ...activityFields, type: { required: true } } },
  leads: {
    topic: TOPICS.LEADS,
    eventType: 'lead.created',
    fields: {
      firstName: { required: true, type: 'string' },
      jobTitle: { type: 'string' },
      lastName: { required: true, type: 'string' },
      email: { type: 'email' },
      company: { type: 'string' },
      phone: { type: 'string' },
    },
  },
  contacts: {
    topic: TOPICS.CONTACTS,
    eventType: 'contact.created',
    fields: {
      firstName: { type: 'string' },
      lastName: { required: true, type: 'string' },
      email: { type: 'email' },
      phone: { type: 'string' },
      accountId: { type: 'string' },
    },
  },
  deals: {
    topic: TOPICS.DEALS,
    eventType: 'deal.created',
    fields: {
      name: { required: true },
      accountId: { required: true },
      amount: { required: true },
      currency: { required: true },
      probability: {}, expectedCloseDate: {}, pipelineId: {}, stageId: {},
    },
  },
  accounts: {
    topic: TOPICS.ACCOUNTS,
    eventType: 'account.created',
    fields: {
      name: { required: true, type: 'string' },
      email:{type:'email'},legalName:{},tradeName:{},subIndustry:{},country:{},city:{},address:{},zipCode:{},
      currency:{},annualRevenue:{type:'number'},employeeCount:{type:'number'},description:{},
      website: { type: 'string' },
      industry: { type: 'string' },
      phone: { type: 'string' },
    },
  },
};

/**
 * Look up a module's import config, falling back to a permissive default
 * (no required fields, best-effort topic) so imports remain fail-open.
 */
export function getModuleConfig(module: string): ModuleConfig {
  return (
    (Object.hasOwn(MODULE_CONFIGS, module) ? MODULE_CONFIGS[module] : undefined) ?? {
      topic: TOPICS.INTEGRATION,
      eventType: IMPORT_FALLBACK_EVENT,
      fields: {},
    }
  );
}

/**
 * Apply an optional per-field transform to a raw string value before validation.
 * Mapping templates may attach a `transform` to each column. Unknown transforms
 * are a no-op so a template can never hard-fail an import.
 */
export function applyTransform(value: string, transform?: string): string {
  if (!transform) return value;
  switch (transform.toLowerCase()) {
    case 'trim':
      return value.trim();
    case 'lowercase':
    case 'lower':
      return value.toLowerCase();
    case 'uppercase':
    case 'upper':
      return value.toUpperCase();
    case 'titlecase':
      return value.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
    case 'digits':
      // Strip everything but digits — handy for phone columns.
      return value.replace(/\D+/g, '');
    default:
      return value;
  }
}

/**
 * Coerce + validate a single mapped row against a module's field rules.
 *
 * @returns `{ ok: true, value }` with type-coerced fields, or
 *   `{ ok: false, error }` describing the first failure.
 */
export function validateRow(
  config: ModuleConfig,
  mapped: Record<string, string>
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const value: Record<string, unknown> = {};
  const problems: string[] = [];

  // CRM templates must not add permissions, ownership, consent or lifecycle fields.
  if (Object.values(MODULE_CONFIGS).includes(config)) {
    if (Object.keys(mapped).some(field => !Object.hasOwn(config.fields, field) && !(config===MODULE_CONFIGS.leads && customKey.test(field)))) {
      return { ok: false, error: 'Unsupported destination field.' };
    }
    for (const [field, cell] of Object.entries(mapped)) {
      if (/^\s*[=+@-]/.test(cell) && !(field === 'phone' && /^\+[0-9][0-9 ().-]*$/.test(cell))) {
        return { ok: false, error: field + ' must be plain text.' };
      }
    }
  }
  // Carry over any mapped keys not explicitly modeled (best-effort passthrough).
  for (const [key, raw] of Object.entries(mapped)) {
    const field = config===MODULE_CONFIGS.leads && customKey.exec(key);
    if (field) {
      if (!raw.trim()) continue;
      const name = field[1]!;
      if (Object.hasOwn(Object.prototype,name)) return {ok:false,error:'Invalid custom field.'};
      const extras = (value.customFields ??= {}) as Record<string,string>;
      extras[name] = raw;
    } else if (!(key in config.fields)) value[key] = raw;
  }

  for (const [field, rule] of Object.entries(config.fields)) {
    const raw = mapped[field];
    const present = raw !== undefined && raw.trim() !== '';

    if (!present) {
      if (rule.required) problems.push(`${field} is required`);
      continue;
    }

    if (field==='currency') {
      const code=raw.trim().toUpperCase();
      if(!currencies.has(code)) problems.push('Use a valid currency code.');
      else value[field]=code;
      continue;
    }
    switch (rule.type) {
      case 'number': {
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          problems.push(`${field} must be a number (got "${raw}")`);
        } else {
          value[field] = num;
        }
        break;
      }
      case 'boolean': {
        const lowered = raw.toLowerCase();
        if (['true', '1', 'yes', 'y'].includes(lowered)) value[field] = true;
        else if (['false', '0', 'no', 'n'].includes(lowered)) value[field] = false;
        else problems.push(`${field} must be a boolean (got "${raw}")`);
        break;
      }
      case 'email': {
        if (!EMAIL_RE.test(raw)) problems.push(`${field} must be a valid email (got "${raw}")`);
        else value[field] = raw;
        break;
      }
      default:
        value[field] = raw;
    }
  }

  if (problems.length > 0) {
    return { ok: false, error: problems.join('; ') };
  }
  return { ok: true, value };
}
