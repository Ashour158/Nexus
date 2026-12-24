import type { JwtPayload } from '@nexus/shared-types';
import type { MetadataPrisma } from '../prisma.js';

type ModuleRef = { id: string; apiName: string; isActive: boolean };
type Restriction = { objectType: string; fieldName: string; allowedRoles: unknown };

// Custom formula fields can depend on other fields. Until there is a dependency
// graph, do not expose a record through a less restricted formula or search hit.
export function moduleVisible(module: ModuleRef, restrictions: Restriction[], roles: string[]) {
  return module.isActive && restrictions.every(rule =>
    (rule.objectType !== module.apiName && rule.objectType !== module.id) ||
    (Array.isArray(rule.allowedRoles) && rule.allowedRoles.some(role => roles.includes(role))));
}

export async function visibleModules(prisma: MetadataPrisma, jwt: JwtPayload, moduleId?: string) {
  const tenantId = jwt.tenantId;
  const modules = await prisma.customModule.findMany({
    where: { tenantId, isActive: true, ...(moduleId && { id: moduleId }) }, orderBy: { id: 'asc' },
  });
  if (!modules.length) return [];
  const restrictions = await prisma.fieldPermission.findMany({
    where: { tenantId, objectType: { in: modules.flatMap(module => [module.apiName, module.id]) } },
  });
  return modules.filter(module => moduleVisible(module, restrictions, jwt.roles ?? []));
}

export function customOwner(jwt: JwtPayload, writing = false) {
  const permissions = jwt.permissions ?? [];
  // Ordinary data:read enables the module, not access to a colleague's records.
  const all = permissions.includes('*') || permissions.includes('data:*') ||
    (permissions.includes('data:read:all') && (!writing || permissions.includes('data:update:all')));
  return all ? undefined : jwt.sub;
}

// Resolve against the authorized source on each search. No stale document can
// survive an archive, module rename, ownership change, reindex or role change.
export async function searchCustomRecords(prisma: MetadataPrisma, jwt: JwtPayload, query: string, offset: number, limit: number, register?: { moduleId: string; archived: boolean }) {
  const modules = await visibleModules(prisma, jwt, register?.moduleId);
  const lookup = new Map(modules.map(module => [module.id, module]));
  const hits: Array<{ id: string; title: string; module: string; apiName: string }> = [];
  if (!modules.length) return { hits, total: 0 };
  const needle = query.trim().toLowerCase();
  let cursor: string | undefined;
  let total = 0;
  for (;;) {
    const rows = await prisma.customRecord.findMany({
      where: { tenantId: jwt.tenantId, ownerId: customOwner(jwt), archivedAt: register?.archived ? { not: null } : null, moduleId: { in: [...lookup.keys()] },
        ...(cursor && { id: { gt: cursor } }) },
      orderBy: { id: 'asc' }, take: 250, select: { id: true, moduleId: true, data: true },
    });
    for (const row of rows) {
      const module = lookup.get(row.moduleId);
      if (!module) continue;
      const values = Object.values(row.data ?? {}).filter(v => typeof v === 'string' || typeof v === 'number').map(String);
      const match = values.find(value => value.toLowerCase().includes(needle));
      if (!match && (register || !module.label.toLowerCase().includes(needle))) continue;
      if (total++ < offset || hits.length >= limit) continue;
      hits.push({ id: row.id, module: module.label, apiName: module.apiName, title: (match || values[0] || module.label).slice(0,160) });
    }
    if (rows.length < 250) break;
    cursor = rows[rows.length - 1]!.id;
  }
  return { hits, total };
}
