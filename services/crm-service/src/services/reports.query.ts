import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import { activityVisibility } from '../lib/private-coaching.js';
import { resolveRecordScope, NexusError } from '@nexus/service-utils';
import { resolveTeamMemberIds } from '../lib/team-resolver.js';
import { z } from 'zod';
import type { CrmPrisma } from '../prisma.js';

/**
 * The report query engine behind `POST /api/v1/reports/query`.
 *
 * It lives here, not in the route, because two callers run it with two different
 * gates: the public route (end-user JWT + `requirePermission`) and the internal
 * route reporting-service uses for scheduled runs (x-service-token + x-tenant-id,
 * no user logged in). Sharing one implementation is what keeps a scheduled report
 * and an on-screen report from returning different rows for the same spec.
 */
export const ReportQuerySpecSchema = z.object({
  entity: z.enum(['deal', 'lead', 'activity', 'account', 'contact']),
  columns: z.array(z.string()).optional(),
  filters: z.array(z.object({ field: z.string(), operator: z.string(), value: z.string() })).optional(),
  groupBy: z.string().optional(),
  sortBy: z.string().optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  limit: z.number().int().positive().max(2000).optional(),
  offset: z.number().int().min(0).max(10000).optional(),
});

export type ReportQuerySpec = z.infer<typeof ReportQuerySpecSchema>;

export interface ReportQueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  total: number;
}

function matchesFilter(
  row: Record<string, unknown>,
  filter: { field: string; operator: string; value: string }
): boolean {
  const raw = Object.hasOwn(row,filter.field) ? row[filter.field] : null;
  const actual = raw instanceof Date ? raw.toISOString() : raw;
  if (filter.operator === 'eq') return String(actual) === filter.value;
  if (filter.operator === 'in')
    return filter.value.split(',').map((v) => v.trim()).includes(String(actual));
  if (filter.operator === 'contains')
    return String(actual ?? '').toLowerCase().includes(filter.value.toLowerCase());
  if (filter.operator === 'neq') return String(actual) !== filter.value;
  if (filter.operator === 'isNull') return actual == null;
  if (filter.operator === 'isNotNull') return actual != null;
  if (actual == null) return false;
  const a = Number(actual);
  const b = Number(filter.value);
  const cmp = Number.isFinite(a) && Number.isFinite(b) ? a - b : String(actual).localeCompare(filter.value);
  if (filter.operator === 'gt') return cmp > 0;
  if (filter.operator === 'lt') return cmp < 0;
  if (filter.operator === 'gte') return cmp >= 0;
  if (filter.operator === 'lte') return cmp <= 0;
  throw new NexusError('VALIDATION_ERROR', 'Unsupported report filter', 400);
}

function groupRows(rows: Record<string, unknown>[], groupBy?: string): Record<string, unknown>[] {
  if (!groupBy) return rows;
  const fields = groupBy.split(',').map((f) => f.trim()).filter(Boolean);
  const groups = new Map<string, { row: Record<string, unknown>; count: number; amount: Prisma.Decimal | null; currency: unknown }>();
  for (const row of rows) {
    const values = fields.map(field => Object.hasOwn(row,field) ? row[field] ?? null : null);
    const key = JSON.stringify(values);
    const existing = groups.get(key) ?? {
      row: Object.fromEntries(fields.map((field,i) => [field, values[i]])),
      count: 0,
      amount: new Prisma.Decimal(0), currency: row.currency,
    };
    existing.count += 1;
    // Counts remain useful for mixed currencies. An unconverted sum would be misleading.
    existing.amount = existing.amount && row.amount != null && row.currency && row.currency === existing.currency
      ? existing.amount.plus(String(row.amount)) : null;
    groups.set(key, existing);
  }
  return Array.from(groups.values()).map((group) => ({
    ...group.row,
    count: group.count,
    'sum(amount)': group.amount?.toNumber() ?? null,
  }));
}

/** Run a report spec for one tenant. `tenantId` is never taken from the spec. */
export async function runReportQuery(
  prisma: CrmPrisma,
  tenantId: string,
  querySpec: ReportQuerySpec,
  audience: Array<{ sub: string; roles: string[]; permissions: string[] }> = []
): Promise<ReportQueryResult> {
  // Each recipient and the author must be able to see every returned row.
  // Apply field masks before predicates, grouping, sorting and projection.
  const blocked = new Set<string>(['tenantId','phoneHash','mobileHash','emailHash','customFields']);
  let allowedOwners: string[] | undefined;
  for (const actor of audience) {
    const module = querySpec.entity;
    const resource = module === 'activity' ? 'activities' : module + 's';
    const scope = resolveRecordScope(actor.permissions, resource + ':read');
    if (!scope) throw new NexusError('FORBIDDEN', 'Dataset access required', 403);
    if (scope !== 'all') {
      const ids = scope === 'team' ? await resolveTeamMemberIds(actor.sub, undefined, tenantId) : [actor.sub];
      allowedOwners = allowedOwners ? allowedOwners.filter(id => ids.includes(id)) : ids;
    }
    if (actor.roles.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN')) continue;
    const policy = await prisma.fieldPermission.findMany({
      where: { tenantId, module, roleName: { in: actor.roles }, deletedAt: null },
      select: { field: true, canRead: true },
    });
    const readable = new Set(policy.filter(p => p.canRead).map(p => p.field));
    for (const rule of policy) if (!readable.has(rule.field)) blocked.add(rule.field);
  }
  if (blocked.has('amount') || blocked.has('currency')) blocked.add('sum(amount)');
  const where = { tenantId, deletedAt: null, ...(allowedOwners && { ownerId: { in: allowedOwners } }) };
  const source =
    querySpec.entity === 'deal'
      ? await prisma.deal.findMany({ where, orderBy: { id: 'asc' } })
      : querySpec.entity === 'lead'
        ? await prisma.lead.findMany({ where, orderBy: { id: 'asc' } })
        : querySpec.entity === 'activity'
          ? await prisma.activity.findMany({ where: { ...where, ...activityVisibility() }, orderBy: { id: 'asc' } })
          : querySpec.entity === 'account'
            ? await prisma.account.findMany({ where, orderBy: { id: 'asc' } })
            : await prisma.contact.findMany({ where, orderBy: { id: 'asc' } });

  const masked = (source as Array<Record<string, unknown>>).map(row =>
    Object.fromEntries(Object.entries(row).filter(([field]) => !blocked.has(field))));
  const filtered = masked.filter((row) =>
    (querySpec.filters ?? []).every((filter) => matchesFilter(row, filter))
  );
  const grouped = groupRows(filtered, querySpec.groupBy);
  const sort = querySpec.sortBy;
  if (sort) grouped.sort((a,b) => String(a[sort] ?? '').localeCompare(String(b[sort] ?? ''), 'en', { numeric: true }) * (querySpec.sortDir === 'desc' ? -1 : 1));
  const total = grouped.length;
  const limit = querySpec.limit ?? 250;
  const offset = querySpec.offset ?? 0;
  const rows = grouped.slice(offset, offset + limit);
  const columns = querySpec.columns ?? Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
  return { columns, total, rows: rows.map(row => Object.fromEntries(columns.map(key =>
    [key, blocked.has(key) || !Object.hasOwn(row, key) ? null : row[key]]))) };
}
