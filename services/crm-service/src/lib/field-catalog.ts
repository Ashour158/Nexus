import { callInternalService, ValidationError } from '@nexus/service-utils';
import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';

const models = new Map([['account', Prisma.AccountScalarFieldEnum], ['deal', Prisma.DealScalarFieldEnum],
  ['lead', Prisma.LeadScalarFieldEnum], ['contact', Prisma.ContactScalarFieldEnum]] as [string, object][]);

export function isRecordField(module: string, field: string): boolean {
  return Object.hasOwn(models.get(module) ?? {}, field);
}

type Definition = { options: unknown; entityType?: string; apiKey?: string; name?: string };
type Catalog = { sets: Array<{ id: string; options: unknown[] }>; labels: Record<string, string> };

export async function resolveOptions(tenantId: string, defs: Definition[], locale?: string) {
  const link = (def: Definition) => (def.options as { globalSetId?: string } | null)?.globalSetId;
  const ids = [...new Set(defs.map(link).filter((id): id is string => !!id))];
  if (!ids.length && !locale) return;
  let catalog: Catalog;
  try {
    const result = await callInternalService<{ data: Catalog }>({
      service: 'metadata-service', baseUrl: process.env.METADATA_SERVICE_URL ?? 'http://metadata-service:3004',
      tenantId, method: 'POST', path: '/api/v1/internal/field-options/resolve', timeoutMs: 3000, body: { ids, locale },
    });
    catalog = result.data;
  } catch (err) {
    if (!ids.length) return; // Optional localization never blocks the base labels.
    throw err;
  }
  for (const def of defs) {
    const label = catalog.labels[`${def.entityType}.${def.apiKey}`];
    if (label) def.name = label;
    const id = link(def);
    if (!id) continue;
    // A retired set detaches to the options captured when linking.
    const values = catalog.sets.find(set => set.id === id)?.options ?? (def.options as { fallback?: unknown[] }).fallback;
    if (!values?.length) throw new ValidationError('Choose an active set with at least one option', {});
    def.options = values;
  }
}
