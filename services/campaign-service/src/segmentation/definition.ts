/**
 * Segment definitions: what a saved segment is, and what it selects.
 *
 * A segment is a saved query over one module's records (contacts, accounts or
 * deals). It is data, not code: a module, a match mode, and a list of
 * field/operator/value conditions. The fields a segment may use come from the
 * metadata layer (base fields plus the tenant's custom fields), so a segment
 * cannot reference a field the module does not have.
 *
 * The same matcher is used for preview, for evaluation and by the record source,
 * so what the builder previews is exactly what evaluation stores.
 */
import { BusinessRuleError } from '@nexus/service-utils';

export type SegmentModule = 'lead' | 'contact' | 'account' | 'deal';
export type SegmentMatch = 'ALL' | 'ANY';

export const SEGMENT_MODULES: SegmentModule[] = ['lead', 'contact', 'account', 'deal'];

export type SegmentOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'starts_with'
  | 'in'
  | 'exists'
  | 'is_empty';

export const SEGMENT_OPERATORS: SegmentOperator[] = [
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'in', 'exists', 'is_empty',
];

/** Operators that take no value. */
export const VALUELESS_OPERATORS: SegmentOperator[] = ['exists', 'is_empty'];

export interface SegmentCondition {
  field: string;
  operator: SegmentOperator;
  value?: unknown;
}

export interface SegmentDefinition {
  module: SegmentModule;
  match: SegmentMatch;
  conditions: SegmentCondition[];
}

/** The base fields each module always has, before the tenant's custom fields. */
export const BASE_FIELDS: Record<SegmentModule, string[]> = {
  lead: ['id','firstName','lastName','company','email','status','source','ownerId','gdprConsent','doNotContact','createdAt','updatedAt'],
  contact: ['id', 'gdprConsent', 'doNotEmail', 'doNotCall', 'firstName', 'lastName', 'email', 'title', 'jobTitle', 'country', 'ownerId', 'accountId', 'createdAt', 'updatedAt'],
  account: ['id', 'name', 'industry', 'website', 'ownerId', 'createdAt', 'updatedAt'],
  deal: ['id', 'name', 'amount', 'stage', 'status', 'ownerId', 'accountId', 'expectedCloseDate', 'createdAt', 'updatedAt'],
};

const NUMBER_FIELDS = new Set(['amount']);
const DATE_FIELDS = new Set(['createdAt', 'updatedAt', 'expectedCloseDate']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Check a definition before it is saved.
 *
 * Refuses, with the field named: an unknown module, an empty condition list, an
 * unknown operator, a condition on a field the module does not have, and a
 * value-less operator carrying a value or a value operator carrying none.
 */
export function validateDefinition(raw: unknown, knownFields: string[]): SegmentDefinition {
  if (!isPlainObject(raw)) throw new BusinessRuleError('Segment definition must be an object');

  const module = raw.module as SegmentModule;
  if (!SEGMENT_MODULES.includes(module)) {
    throw new BusinessRuleError(`Unknown module "${String(raw.module)}". Use one of: ${SEGMENT_MODULES.join(', ')}`);
  }

  const match = ((raw.match as string) ?? 'ALL').toUpperCase() as SegmentMatch;
  if (match !== 'ALL' && match !== 'ANY') {
    throw new BusinessRuleError('match must be ALL or ANY');
  }

  const rawConditions = raw.conditions;
  if (!Array.isArray(rawConditions) || rawConditions.length === 0) {
    throw new BusinessRuleError('A segment needs at least one condition');
  }
  if (rawConditions.length > 25) {
    throw new BusinessRuleError('A segment may have at most 25 conditions');
  }

  const allowed = new Set([...BASE_FIELDS[module], ...knownFields]);
  const conditions: SegmentCondition[] = [];

  rawConditions.forEach((c, index) => {
    if (!isPlainObject(c)) throw new BusinessRuleError(`Condition ${index + 1} must be an object`);
    const field = c.field;
    if (typeof field !== 'string' || field.length === 0) {
      throw new BusinessRuleError(`Condition ${index + 1} has no field`);
    }
    if (!allowed.has(field)) {
      throw new BusinessRuleError(`Condition ${index + 1}: "${field}" is not a field on ${module}`);
    }
    const operator = c.operator as SegmentOperator;
    if (!SEGMENT_OPERATORS.includes(operator)) {
      throw new BusinessRuleError(`Condition ${index + 1}: unknown operator "${String(c.operator)}"`);
    }
    const valueless = VALUELESS_OPERATORS.includes(operator);
    if (valueless) {
      if (c.value !== undefined && c.value !== null && c.value !== '') {
        throw new BusinessRuleError(`Condition ${index + 1}: "${operator}" takes no value`);
      }
      conditions.push({ field, operator });
      return;
    }
    if (c.value === undefined || c.value === null || c.value === '') {
      throw new BusinessRuleError(`Condition ${index + 1}: "${operator}" needs a value`);
    }
    if (operator === 'in' && !Array.isArray(c.value)) {
      throw new BusinessRuleError(`Condition ${index + 1}: "in" needs a list of values`);
    }
    conditions.push({ field, operator, value: c.value });
  });

  return { module, match, conditions };
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function asDate(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' || typeof value === 'number') {
    const t = new Date(value).getTime();
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/**
 * Does one record satisfy one condition?
 *
 * Typed on purpose: numbers compare as numbers, dates as times, everything else
 * as text. A record that is missing the field satisfies nothing except
 * `is_empty`, so a segment never quietly matches every record because a field
 * was absent.
 */
export function matchesCondition(record: Record<string, unknown>, condition: SegmentCondition): boolean {
  const custom = record.customFields;
  const actual = Object.hasOwn(record, condition.field) ? record[condition.field]
    : custom && typeof custom === 'object' && Object.hasOwn(custom, condition.field)
      ? (custom as Record<string, unknown>)[condition.field] : undefined;
  const expected = condition.value;

  if (condition.operator === 'exists') {
    return actual !== undefined && actual !== null && actual !== '';
  }
  if (condition.operator === 'is_empty') {
    return actual === undefined || actual === null || actual === '';
  }

  switch (condition.operator) {
    case 'eq':
      return String(actual) === String(expected);
    case 'neq':
      return actual === undefined || actual === null ? true : String(actual) !== String(expected);
    case 'contains':
      return actual !== undefined && actual !== null && String(actual).toLowerCase().includes(String(expected).toLowerCase());
    case 'starts_with':
      return actual !== undefined && actual !== null && String(actual).toLowerCase().startsWith(String(expected).toLowerCase());
    case 'in': {
      const list = Array.isArray(expected) ? expected.map(String) : String(expected).split(',').map((s) => s.trim());
      return list.includes(String(actual));
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const left = asNumber(actual) ?? asDate(actual);
      const right = asNumber(expected) ?? asDate(expected);
      if (left === null || right === null) return false;
      if (condition.operator === 'gt') return left > right;
      if (condition.operator === 'gte') return left >= right;
      if (condition.operator === 'lt') return left < right;
      return left <= right;
    }
    default:
      return false;
  }
}

/** Does one record satisfy the whole definition? */
export function matchesDefinition(record: Record<string, unknown>, definition: SegmentDefinition): boolean {
  if (definition.match === 'ANY') {
    return definition.conditions.some((c) => matchesCondition(record, c));
  }
  return definition.conditions.every((c) => matchesCondition(record, c));
}

/** The plain sentence a segment reads as, for lists and previews. */
export function describeDefinition(definition: SegmentDefinition): string {
  const label = (c: SegmentCondition) => {
    const f = c.field;
    switch (c.operator) {
      case 'eq': return `${f} is ${String(c.value)}`;
      case 'neq': return `${f} is not ${String(c.value)}`;
      case 'gt': return `${f} is greater than ${String(c.value)}`;
      case 'gte': return `${f} is at least ${String(c.value)}`;
      case 'lt': return `${f} is less than ${String(c.value)}`;
      case 'lte': return `${f} is at most ${String(c.value)}`;
      case 'contains': return `${f} contains "${String(c.value)}"`;
      case 'starts_with': return `${f} starts with "${String(c.value)}"`;
      case 'in': return `${f} is one of ${(Array.isArray(c.value) ? c.value : [c.value]).map(String).join(', ')}`;
      case 'exists': return `${f} is set`;
      case 'is_empty': return `${f} is empty`;
      default: return `${f} ${c.operator}`;
    }
  };
  const joiner = definition.match === 'ANY' ? ' or ' : ' and ';
  return `Every ${definition.module} where ${definition.conditions.map(label).join(joiner)}`;
}

export function isNumericField(field: string): boolean {
  return NUMBER_FIELDS.has(field);
}

export function isDateField(field: string): boolean {
  return DATE_FIELDS.has(field);
}
