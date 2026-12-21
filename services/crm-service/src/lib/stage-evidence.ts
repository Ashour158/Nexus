import { BusinessRuleError } from '@nexus/service-utils';

function field(record: unknown, name: string): unknown {
  if (!record || typeof record !== 'object' || !Object.hasOwn(record, name)) return undefined;
  return (record as Record<string, unknown>)[name];
}

// Pipeline Stage.requiredFields is independent of the optional Blueprint.
// A configured entry requirement applies to every client using the deal service.
export function requireStageEvidence(required: unknown, record: object) {
  if (!Array.isArray(required)) return; // legacy empty JSON object
  const missing = required.filter(name => {
    if (typeof name !== 'string') return true;
    const value = name.split('.').reduce<unknown>(field, record);
    if (typeof value === 'string') return !value.trim();
    if (Array.isArray(value)) return !value.length;
    if (value && typeof value === 'object' && !(value instanceof Date)) return !Object.keys(value).length;
    return value === undefined || value === null;
  });
  if (missing.length) throw new BusinessRuleError('Complete these fields before entering this stage: ' +
    missing.join(', '), { missingFields: missing });
}
