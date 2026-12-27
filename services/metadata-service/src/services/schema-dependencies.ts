import { NotFoundError, ValidationError } from '@nexus/service-utils';
import { Prisma, type CustomModuleField } from '../../../../node_modules/.prisma/metadata-client/index.js';
import { readRollupConfig } from './field-config.js';
import { optionValues } from './custom-record-validator.js';
import { referencesField } from './formula-engine.js';

export function changesFieldIdentity(
  field: CustomModuleField,
  next: { apiName?: string; type?: string; lookupModule?: string | null },
) {
  return (next.apiName !== undefined && next.apiName !== field.apiName)
    || (next.type !== undefined && next.type.toUpperCase() !== field.type.toUpperCase())
    || (['LOOKUP', 'MULTILOOKUP'].includes(field.type.toUpperCase()) && next.lookupModule !== undefined && next.lookupModule !== field.lookupModule);
}

/** Run inside the same transaction as the destructive mutation. Archived records count too. */
export async function assertSchemaChangeSafe(
  db: Prisma.TransactionClient, tenantId: string, moduleId: string, field?: CustomModuleField,
) {
  const module = await db.customModule.findFirst({ where: { tenantId, id: moduleId }, select: { apiName: true } });
  if (!module) throw new NotFoundError('CustomModule', moduleId);
  const address = { tenantId, moduleId };
  const target = [moduleId, module.apiName];
  const key = field?.apiName;
  function block(reason: string): never {
    throw new ValidationError('Cannot change ' + (key ?? module!.apiName) + '. ' + reason, {});
  }
  const record = await db.customRecord.findFirst({
    where: { ...address, ...(key ? { data: { path: [key], not: Prisma.DbNull } } : {}) },
    select: { id: true },
  });
  if (record) block(key
    ? 'Migrate saved values, including archived records, before changing this field.'
    : 'This module contains records. Deactivate it to retain its history.');
  const dependencies = await db.customModuleField.findMany({
    where: {
      tenantId, OR: [
        { type: { equals: 'ROLLUP', mode: 'insensitive' } },
        ...(field
          ? [{ moduleId, id: { not: field.id }, formula: { not: null } }]
          : [{ moduleId: { not: moduleId }, lookupModule: { in: target } }]),
      ],
    },
    select: { type: true, moduleId: true, apiName: true, options: true, lookupModule: true, formula: true },
  });
  for (const dep of dependencies) {
    if (!field && dep.moduleId === moduleId) continue;
    const type = dep.type.toUpperCase();
    if (!field && ['LOOKUP', 'MULTILOOKUP'].includes(type) && dep.lookupModule && target.includes(dep.lookupModule)) {
      block('Update lookup ' + dep.apiName + ' first.');
    }
    if (key && type === 'FORMULA' && dep.formula && referencesField(dep.formula, key)) {
      block('Update formula ' + dep.apiName + ' first.');
    }
    if (type !== 'ROLLUP') continue;
    const source = readRollupConfig(dep.options);
    if (!source || !target.includes(source.childModule)) continue;
    if (!key || key === source.linkField || key === source.childField || Object.hasOwn(source.filter ?? {}, key)
      || (source.function !== 'COUNT' && ['currency', 'currencyCode'].includes(key))) {
      block('Update rollup ' + dep.apiName + ' first.');
    }
  }
  if (field) {
    const layouts = await db.customModuleLayout.findMany({ where: address, select: { sections: true, name: true } });
    for (const layout of layouts) {
      if (Array.isArray(layout.sections) && layout.sections.some(section =>
        section && typeof section === 'object' && 'fields' in section && Array.isArray(section.fields)
        && (section.fields.includes(field.apiName) || section.fields.includes(field.id)))) {
        block('Remove the field from layout ' + layout.name + ' first.');
      }
    }
  }
  const related = await db.relatedListConfig.findFirst({
    where: { tenantId, ...(key
      ? { relatedModule: { in: target }, OR: [{ displayFields: { has: key } }, { sortBy: key }] }
      : { OR: [{ module: { in: target } }, { relatedModule: { in: target } }] }) },
    select: { name: true },
  });
  if (related) block('Update related list ' + related.name + ' first.');
  const view = await db.customColumnView.findFirst({
    where: { ...address, scope: 'shared', ...(field ? { fieldIds: { has: field.id } } : {}) },
    select: { name: true },
  });
  if (view) block('Update shared view ' + view.name + ' first.');
}

/** Protect saved picklist values on direct edits, import previews and imports.
 * The same option identity as record validation allows label-only changes.
 */
export async function assertOptionChangeSafe(
  db: Prisma.TransactionClient, field: CustomModuleField,
  next: { type?: string; options?: unknown; defaultValue?: unknown },
) {
  const type = (next.type ?? field.type).toUpperCase();
  if (!['PICKLIST', 'MULTISELECT'].includes(type) ||
      (next.options === undefined && next.defaultValue === undefined)) return;
  const sameType = type === field.type.toUpperCase();
  const previous = sameType ? optionValues(field.options) : new Set<string>();
  const allowed = optionValues(next.options === undefined ? field.options : next.options);
  const block = (message: string) => {
    throw new ValidationError('Cannot change ' + field.apiName + '. ' + message, {});
  };
  if (!allowed.size) {
    // An empty option set accepts arbitrary strings in the record validator.
    if (previous.size) block('Keep at least one valid option to retain value restrictions.');
    return;
  }
  const fallback = next.defaultValue === undefined ? field.defaultValue : next.defaultValue;
  if (fallback != null && fallback !== '') {
    const values = type === 'MULTISELECT' && Array.isArray(fallback) ? fallback : [fallback];
    if (values.some(value => !allowed.has(String(value)))) {
      block('Replace the default with an allowed option first.');
    }
  }
  // Identity changes already require an empty field. Reordering or adding
  // choices does not narrow an existing finite set.
  if (!sameType || (previous.size && [...previous].every(value => allowed.has(value)))) return;

  // JSONB containment tests a scalar choice or every member of a multiselect.
  // Check even archived records without reading values into the application.
  const invalid = await db.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found FROM "CustomRecord"
    WHERE "tenantId" = ${field.tenantId} AND "moduleId" = ${field.moduleId}
      AND (data -> ${field.apiName}::text) NOT IN ('null'::jsonb, '""'::jsonb, '[]'::jsonb)
      AND NOT ((data -> ${field.apiName}::text) <@ ${JSON.stringify([...allowed])}::jsonb)
    LIMIT 1`;
  if (invalid.length) block('Migrate saved choices, including archived records, before removing options.');
}
