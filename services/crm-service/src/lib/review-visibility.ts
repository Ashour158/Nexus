import type { JwtPayload } from '@nexus/shared-types';
import { checkPermission, PERMISSIONS, resolveRecordScope } from '@nexus/service-utils';
import type { PendingChange } from '../../../../node_modules/.prisma/crm-client/index.js';
import type { CrmPrisma } from '../prisma.js';
import { buildReadAccessContext, resolveSubordinateIds } from './access-context.js';
import { decideAccess, loadSharingContext } from './sharing.js';

const modules = ['account', 'contact', 'deal'] as const;
type Module = typeof modules[number];

async function reviewModule(db: CrmPrisma, jwt: JwtPayload, module: Module,
  items: PendingChange[], bearer?: string) {
  const permissions = jwt.permissions ?? [];
  const read = resolveRecordScope(permissions, module + 's:read');
  if (!read || !items.length) return [];
  const tenantId = jwt.tenantId;
  const ids = [...new Set(items.map(r => r.recordId))];
  const { ownershipWhere, roles, teamIds } = await buildReadAccessContext(jwt, module, bearer, db);
  const where = { tenantId, id: { in: ids }, deletedAt: null, ...ownershipWhere };
  const select = { id: true, ownerId: true, updatedAt: true } as const;
  const records = module === 'account'
    ? await db.account.findMany({ where, select: { ...select, name: true, territoryId: true } })
    : module === 'contact'
      ? await db.contact.findMany({ where, select: { ...select, firstName: true, lastName: true } })
      : await db.deal.findMany({ where, select: { ...select, name: true, territoryId: true } });
  if (!records.length) return [];
  const admin = roles.some(r => r === 'SUPER_ADMIN' || r === 'ADMIN');
  const [sharing, fields, locks, team] = await Promise.all([
    loadSharingContext(db, tenantId, module, ids),
    admin ? [] : db.fieldPermission.findMany({
      where: { tenantId, module, roleName: { in: roles }, deletedAt: null },
      select: { field: true, canRead: true, canEdit: true },
    }),
    admin ? [] : db.recordLock.findMany({
      where: { tenantId, module, recordId: { in: ids }, unlockedAt: null, lockedBy: { not: jwt.sub } },
      select: { recordId: true },
    }),
    teamIds ?? (!admin && records.some(row => row.ownerId !== jwt.sub)
      ? resolveSubordinateIds(jwt, bearer) : undefined),
  ]);
  const write = resolveRecordScope(permissions, module + 's:update');
  const within = (scope: typeof write, ownerId: string) =>
    scope === 'all' || (scope !== null && (ownerId === jwt.sub || (scope === 'team' && team?.has(ownerId))));
  const locked = new Set(locks.map(row => row.recordId));
  const byId = new Map(records.map(row => [row.id, row]));
  // Fetch field policy once per module. Fail closed on a failed policy read.
  const permitted = (key: string, mode: 'canRead' | 'canEdit') => {
    const rules = fields.filter(f => f.field === key);
    return !rules.length || rules.some(f => f[mode]);
  };
  const visible = (key: string) => permitted(key, 'canRead');
  return items.flatMap(item => {
    const row = byId.get(item.recordId);
    if (!row || !decideAccess(sharing, jwt, row, 'read', team)) return [];
    const displayName = 'name' in row ? (visible('name') ? row.name : '')
      : [visible('firstName') && row.firstName, visible('lastName') && row.lastName].filter(Boolean).join(' ');
    const entries = Object.entries((item.changes ?? {}) as Record<string, unknown>);
    const keys = (key: string, value: unknown) => key === 'customFields' && value && typeof value === 'object'
      ? [key, ...Object.keys(value).flatMap(k => [k, 'customFields.' + k])] : [key];
    const readable = entries.filter(([key, value]) => keys(key, value).every(visible));
    const restricted = readable.length !== entries.length;
    const editable = !restricted && entries.every(([key, value]) => keys(key, value).every(k => permitted(k, 'canEdit')));
    const canReject = !!(item.status === 'PENDING' && editable && checkPermission(permissions, PERMISSIONS.SETTINGS.UPDATE)
      && within(read, row.ownerId) && within(write, row.ownerId) && !locked.has(row.id)
      && decideAccess(sharing, jwt, row, 'write', team));
    const stale = item.baseRevision?.getTime() !== row.updatedAt.getTime();
    const own = item.submittedById === jwt.sub;
    return [{
      id: item.id, module, recordId: item.recordId, displayName: displayName || null,
      status: item.status, createdAt: item.createdAt, changes: Object.fromEntries(readable),
      restricted, stale, own, canReject, canApprove: canReject && !stale && !own,
    }];
  });
}

// Bounded queries per module regardless of the number of drafts on the page.
// Preserve the queue's chronological order without exposing raw audit metadata.
export async function visibleReviews(db: CrmPrisma, jwt: JwtPayload, items: PendingChange[], bearer?: string) {
  const batches = await Promise.all(modules.map(module =>
    reviewModule(db, jwt, module, items.filter(item => item.module === module), bearer)));
  const visible = new Map(batches.flat().map(row => [row.id, row]));
  return items.flatMap(item => visible.get(item.id) ?? []);
}
