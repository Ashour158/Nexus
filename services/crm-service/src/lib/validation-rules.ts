import type { CrmPrisma } from '../prisma.js';

export type ValidationCondition = { field: string; operator: string; value?: unknown };
export type ValidationRequirement = {
  field: string;
  rule:
    | 'required'
    | { min?: number; max?: number }
    | { pattern: string };
};

function present(value: unknown) {
  return value != null && (typeof value !== 'string' || value.trim() !== '');
}

function getPath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, segment) => {
    if (acc == null || typeof acc !== 'object') return undefined;
    if (!Object.hasOwn(acc, segment)) return undefined;
    return (acc as Record<string, unknown>)[segment];
  }, obj);
}

export function evalPredicate(cond: unknown, payload: Record<string, unknown>): boolean {
  if (!cond || typeof cond !== 'object') return true;
  const c = cond as Record<string, unknown>;

  if (Array.isArray(c.and)) {
    return c.and.every((x) => evalPredicate(x, payload));
  }
  if (Array.isArray(c.or)) {
    return c.or.some((x) => evalPredicate(x, payload));
  }
  if (typeof c.not === 'object' && c.not !== null) {
    return !evalPredicate(c.not, payload);
  }

  const field = typeof c.field === 'string' ? c.field : undefined;
  const op = c.op ?? c.operator;
  const value = c.value;
  if (!field || !op) return true;

  const actual = getPath(payload, field);
  switch (op) {
    case 'isNull': return !present(actual);
    case 'isNotNull': return present(actual);
    case 'eq':
      return typeof value === 'number' && present(actual) ? Number(actual) === value : actual === value;
    case 'neq':
      return typeof value === 'number' && present(actual) ? Number(actual) !== value : actual !== value;
    case 'gt':
      return Number(actual) > Number(value);
    case 'gte':
      return Number(actual) >= Number(value);
    case 'lt':
      return Number(actual) < Number(value);
    case 'lte':
      return Number(actual) <= Number(value);
    case 'in':
      return Array.isArray(value) ? value.includes(actual) : false;
    case 'contains':
      return typeof actual === 'string' && typeof value === 'string'
        ? actual.toLowerCase().includes(value.toLowerCase())
        : false;
    case 'exists':
      return value ? actual !== undefined && actual !== null : actual == null;
    default:
      return true;
  }
}

export function requirementSatisfied(req: unknown, payload: Record<string, unknown>): boolean {
  if (!req || typeof req !== 'object') return true;
  const r = req as Record<string, unknown>;
  if (Array.isArray(r.requiredFields)) {
    return r.requiredFields.every((f) => {
      if (typeof f !== 'string') return true;
      const v = getPath(payload, f);
      return present(v);
    });
  }
  if (typeof r.field === 'string') {
    const v = getPath(payload, r.field);
    if (!present(v)) return false;
    if (!r.rule || typeof r.rule !== 'object') return true;
    const rule = r.rule as Record<string, unknown>;
    if (typeof rule.pattern === 'string') {
      // Existing rules only. New rules cannot register arbitrary expressions.
      try { return new RegExp(rule.pattern).test(String(v)); } catch { return false; }
    }
    const number = Number(v);
    return Number.isFinite(number) && (rule.min === undefined || number >= Number(rule.min))
      && (rule.max === undefined || number <= Number(rule.max));
  }
  return true;
}

export async function validateRecord(
  prisma: CrmPrisma,
  tenantId: string,
  objectType: string,
  record: Record<string, unknown>
): Promise<{ valid: boolean; errors: string[] }> {
  const rules = await prisma.validationRule.findMany({
    where: { tenantId, objectType, deletedAt: null, isActive: true },
  });

  const errors: string[] = [];

  for (const rule of rules) {
    const condition = rule.condition as unknown as ValidationCondition;
    const requirement = rule.requirement as unknown as ValidationRequirement;

    if (!evalPredicate(condition, record)) continue;

    if (!requirementSatisfied(requirement, record)) {
      errors.push(rule.errorMessage);
    }
  }

  return { valid: errors.length === 0, errors };
}
