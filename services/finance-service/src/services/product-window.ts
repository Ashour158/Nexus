import { ValidationError } from '@nexus/service-utils';

function fieldsOf(value: unknown) {
  return value && typeof value==='object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function productAvailability(fields: unknown, today=new Date().toISOString().slice(0,10)) {
  const {salesStart,salesEnd}=fieldsOf(fields);
  function day(input:unknown) {
    if (input==null || input==='') return '';
    if (typeof input==='string' && /^\d{4}-\d{2}-\d{2}$/.test(input)
      && Number.isFinite(Date.parse(input)) && new Date(input).toISOString().slice(0,10)===input) return input;
    throw new ValidationError('Use valid catalog dates in YYYY-MM-DD format.');
  }
  const from=day(salesStart), to=day(salesEnd);
  if (from && to && from>to) throw new ValidationError('Sales must end on or after their start date.');
  if (from && today<from) return 'Sales begin '+from;
  if (to && today>to) return 'Sales ended '+to;
  return null;
}
