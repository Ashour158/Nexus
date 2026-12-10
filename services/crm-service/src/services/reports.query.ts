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
  const actual = row[filter.field];
  if (filter.operator === 'eq') return String(actual) === filter.value;
  if (filter.operator === 'in')
    return filter.value.split(',').map((v) => v.trim()).includes(String(actual));
  if (filter.operator === 'contains')
    return String(actual ?? '').toLowerCase().includes(filter.value.toLowerCase());
  return true;
}

function groupRows(rows: Record<string, unknown>[], groupBy?: string): Record<string, unknown>[] {
  if (!groupBy) return rows;
  const fields = groupBy.split(',').map((f) => f.trim()).filter(Boolean);
  const groups = new Map<string, { row: Record<string, unknown>; count: number; amount: number }>();
  for (const row of rows) {
    const key = fields.map((field) => String(row[field] ?? '')).join('|');
    const existing = groups.get(key) ?? {
      row: Object.fromEntries(fields.map((field) => [field, row[field] ?? null])),
      count: 0,
      amount: 0,
    };
    existing.count += 1;
    existing.amount += Number(row.amount ?? 0);
    groups.set(key, existing);
  }
  return Array.from(groups.values()).map((group) => ({
    ...group.row,
    count: group.count,
    'sum(amount)': group.amount,
  }));
}

/** Run a report spec for one tenant. `tenantId` is never taken from the spec. */
export async function runReportQuery(
  prisma: CrmPrisma,
  tenantId: string,
  querySpec: ReportQuerySpec
): Promise<ReportQueryResult> {
  const fetchCap = Math.min(
    5000,
    Math.max(500, (querySpec.limit ?? 250) + (querySpec.offset ?? 0) + 100)
  );
  const where = { tenantId };
  const source =
    querySpec.entity === 'deal'
      ? await prisma.deal.findMany({ where, take: fetchCap })
      : querySpec.entity === 'lead'
        ? await prisma.lead.findMany({ where, take: fetchCap })
        : querySpec.entity === 'activity'
          ? await prisma.activity.findMany({ where, take: fetchCap })
          : querySpec.entity === 'account'
            ? await prisma.account.findMany({ where, take: fetchCap })
            : await prisma.contact.findMany({ where, take: fetchCap });

  const filtered = (source as Array<Record<string, unknown>>).filter((row) =>
    (querySpec.filters ?? []).every((filter) => matchesFilter(row, filter))
  );
  const grouped = groupRows(filtered, querySpec.groupBy);
  const total = grouped.length;
  const limit = querySpec.limit ?? 250;
  const offset = querySpec.offset ?? 0;
  const rows = grouped.slice(offset, offset + limit);
  const columns = querySpec.columns ?? Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
  return { columns, rows, total };
}
