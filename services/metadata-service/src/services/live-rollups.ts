import type { JwtPayload } from '@nexus/shared-types';
import type { MetadataPrisma } from '../prisma.js';
import { customOwner, visibleModules } from './custom-visibility.js';
import { readRollupConfig } from './field-config.js';
import { computeRollup, matchesFilter } from './rollup.js';

type Data = Record<string, unknown>;
type RollupStatus = { asOf: string; count?: number; currency?: string; unavailable?: string };
type Parent = { id: string; data: Data; rollups?: Record<string, RollupStatus> };

// Rollups are viewer-specific. Rebuild from linked records in one query per
// definition for the entire page. No persisted deltas or worker offsets, so
// replays and retries cannot double-count or resurrect an old relationship.
export async function hydrateRollups(
  prisma: MetadataPrisma, jwt: JwtPayload, fields: Array<{type: string; apiName: string; options: unknown}>,
  parents: Parent[],
) {
  const definitions = fields.filter(f => f.type.toUpperCase() === 'ROLLUP');
  if (!parents.length || !definitions.length) return;
  const modules = await visibleModules(prisma, jwt);
  const tenantId = jwt.tenantId;
  for (const field of definitions) {
    const key = field.apiName;
    const asOf = new Date().toISOString();
    const config = readRollupConfig(field.options);
    const child = modules.find(m => m.id === config?.childModule || m.apiName === config?.childModule);
    for (const parent of parents) {
      parent.data[key] = null;
      parent.rollups ??= {};
      parent.rollups[key] = { asOf, unavailable: 'Source unavailable' };
    }
    if (!config || !child) continue;
    const moduleId = child.id;
    const schema = await prisma.customModuleField.findMany({
      where: { tenantId, moduleId }, select: { apiName: true, type: true },
    });
    const link = schema.find(f => f.apiName === config.linkField);
    if (!link || !['LOOKUP', 'TEXT'].includes(link.type)) continue;
    const source = schema.find(f => f.apiName === config.childField);
    if (config.function !== 'COUNT' && (!source || !['CURRENCY', 'NUMBER'].includes(source.type))) continue;
    if (Object.keys(config.filter ?? {}).some(k => !schema.some(f => f.apiName === k))) continue;
    const children = await prisma.customRecord.findMany({
      where: {
        tenantId, moduleId, ownerId: customOwner(jwt), archivedAt: null,
        OR: parents.map(p => ({ data: { path: [config.linkField], equals: p.id } })),
      },
      select: { data: true }, take: 10001,
    });
    if (children.length > 10000) {
      for (const parent of parents) parent.rollups![key] = { asOf, unavailable: 'Too many linked records to rebuild' };
      continue;
    }
    const grouped = new Map<string, Data[]>();
    for (const row of children) {
      const data = row.data as Data;
      if (!matchesFilter(data, config.filter)) continue;
      const id = String(data[config.linkField]);
      const group = grouped.get(id) ?? [];
      group.push(data);
      grouped.set(id, group);
    }
    for (const parent of parents) {
      const rows = grouped.get(parent.id) ?? [];
      let currency: string | undefined;
      if (config.function !== 'COUNT' && source?.type === 'CURRENCY' && rows.length) {
        const codes = new Set(rows.map(r => String(r.currency ?? r.currencyCode ?? '').trim().toUpperCase()));
        const code = [...codes][0];
        if (codes.size !== 1 || !code || !/^[A-Z]{3}$/.test(code)) {
          parent.rollups![key] = { asOf, unavailable: 'Mixed or missing currency' };
          continue;
        }
        currency = code;
      }
      const result = computeRollup(config, rows);
      if (result.value !== null && !Number.isFinite(result.value)) continue;
      parent.data[key] = result.value;
      parent.rollups![key] = { asOf, count: result.count, currency };
    }
  }
}
