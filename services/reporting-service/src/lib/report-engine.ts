import { canReadWorkspace } from './workspace-access.js';
import type { Actor } from './report-audience.js';
import { callInternalService, checkPermission, NexusError } from '@nexus/service-utils';
import type { ReportingPrisma } from '../prisma.js';

export type ReportFilter = {
  field: string;
  operator: 'eq' | 'neq' | 'gt' | 'lt' | 'gte' | 'lte' | 'contains' | 'in' | 'isNull' | 'isNotNull';
  value?: unknown;
};

export type ReportObjectType =
  | `custom:${string}`
  | 'deals'
  | 'contacts'
  | 'activities'
  | 'leads'
  | 'accounts'
  | 'orders'
  | 'invoices'
  | 'tickets'
  | 'campaigns'
  | 'subscriptions'
  | 'commissions'
  | 'revenue'
  | 'quotes'
  | 'pipeline_analytics'
  | 'revenue_analytics';

export type ReportQuery = {
  objectType: ReportObjectType;
  columns: string[];
  filters: ReportFilter[];
  groupBy?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
};

/** UI / builder field keys → CRM Prisma field names per entity. */
const FIELD_MAP: Record<string, Record<string, string>> = {
  deals: {
    value: 'amount',
    stage: 'stageId',
    closeDate: 'expectedCloseDate',
    wonAt: 'actualCloseDate',
  },
  contacts: {},
  activities: {},
  leads: {
    score: 'score',
  },
  accounts: {
    annualRevenue: 'annualRevenue',
    healthScore: 'healthScore',
  },
};

function mapField(objectType: ReportQuery['objectType'], field: string): string {
  return FIELD_MAP[objectType]?.[field] ?? field;
}

function mapFilters(objectType: ReportQuery['objectType'], filters: ReportFilter[]) {
  return filters.map((f) => ({
    field: mapField(objectType, f.field),
    operator: f.operator,
    value:
      f.value === undefined || f.value === null
        ? ''
        : Array.isArray(f.value)
          ? f.value.join(',')
          : String(f.value),
  }));
}

function mapColumns(objectType: ReportQuery['objectType'], columns: string[]): string[] {
  return columns.map((c) => mapField(objectType, c));
}

function entityFromObjectType(
  o: ReportQuery['objectType']
): 'deal' | 'lead' | 'activity' | 'account' | 'contact' {
  switch (o) {
    case 'deals':
      return 'deal';
    case 'contacts':
      return 'contact';
    case 'activities':
      return 'activity';
    case 'leads':
      return 'lead';
    case 'accounts':
      return 'account';
    default:
      throw new NexusError('VALIDATION_ERROR', 'Unsupported report object', 422);
  }
}

export type ExecuteReportOptions = {
  authorization?: string;
  /** When set (scheduled jobs), load deals via CRM internal API + token. */
  serviceToken?: string;
  audience?: Actor[];
};

/**
 * Executes a report against CRM data (same pattern as `executor.service.ts`).
 * Either pass a user `authorization` header, or `serviceToken` + rely on tenant in query path (schedules).
 */
export async function executeReport(
  _prisma: ReportingPrisma,
  tenantId: string,
  query: ReportQuery,
  opts: ExecuteReportOptions = {}
): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const limit = Math.min(query.limit ?? 500, 2000);
  const offset = query.offset ?? 0;

  if (query.objectType.startsWith('custom:')) {
    const id = query.objectType.slice(7);
    if (!opts.authorization || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      throw new NexusError('FORBIDDEN', 'An active user session is required for a custom report', 403);
    }
    const base = (process.env.METADATA_SERVICE_URL ?? 'http://localhost:3004').replace(/(?:\/api\/v1)?\/?$/, '');
    const records = new Map<string, Record<string, unknown>>();
    for (let page = 1; ; page++) {
      const res = await fetch(base + '/api/v1/custom-modules/' + id + '/records?pageSize=200&page=' + page, {
        headers: { authorization: opts.authorization, 'x-tenant-id': tenantId }, redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (res.status === 403 || res.status === 404) throw new NexusError('FORBIDDEN', 'Custom module unavailable', 403);
      if (!res.ok) throw new Error('Custom report source unavailable');
      const result = await res.json() as {
        data: { id: string; moduleId: string; tenantId: string; data: Record<string, unknown>; createdAt: string; updatedAt: string }[];
        pagination: { total: number; totalPages: number; page: number };
      };
      if (result.pagination.page !== page || result.pagination.total > 10000) throw new Error('Custom report too large or incomplete');
      for (const row of result.data) {
        if (row.tenantId !== tenantId || row.moduleId !== id || records.has(row.id)) throw new Error('Custom report scope changed');
        records.set(row.id, { ...row.data, id: row.id, createdAt: row.createdAt, updatedAt: row.updatedAt });
      }
      if (page >= result.pagination.totalPages) {
        if (records.size !== result.pagination.total) throw new Error('Custom report changed during read');
        break;
      }
    }
    let filtered = applyFiltersInMemory([...records.values()], query.filters, query.objectType);
    if (query.groupBy) {
      const key = query.groupBy;
      if (key === 'count' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(key) || !query.columns.includes(key) ||
          query.columns.some(column => column !== key && column !== 'count')) {
        throw new NexusError('VALIDATION_ERROR','Choose the group field and count for this report.',422);
      }
      const counts = new Map<unknown,number>();
      for (const row of filtered) {
        const value = Object.hasOwn(row,key) ? row[key] ?? null : null;
        if (value !== null && typeof value === 'object') throw new NexusError('VALIDATION_ERROR','Choose a scalar field.',422);
        counts.set(value, (counts.get(value) ?? 0) + 1);
      }
      filtered = [...counts].map(([value,count]) => ({ [key]:value, count }));
    }
    const sort = query.sortBy;
    if (sort) filtered.sort((a,b) => String(a[sort] ?? '').localeCompare(String(b[sort] ?? ''), 'en', { numeric: true }) * (query.sortDir === 'desc' ? -1 : 1));
    return { rows: projectColumns(filtered.slice(offset, offset + limit), query), total: filtered.length };
  }

  // Route analytics queries to ClickHouse via analytics-service
  if (query.objectType === 'pipeline_analytics' || query.objectType === 'revenue_analytics') {
    if (!opts.audience?.length || opts.audience.some(actor => !checkPermission(actor.permissions, 'deals:read:all'))) {
      throw new NexusError('FORBIDDEN', 'Tenant-wide deals access required', 403);
    }
    for (const actor of opts.audience) {
      if (!await canReadWorkspace({ tenantId, roles: actor.roles }, ['deal'])) {
        throw new NexusError('FORBIDDEN', 'Unrestricted deal access required', 403);
      }
    }
    return executeAnalyticsReport(tenantId, query, limit, offset);
  }

  const crm = (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/(?:\/api\/v1)?\/?$/, '');

  if (opts.serviceToken && !opts.authorization) {
    return executeReportViaServiceToken(crm, tenantId, query, limit, offset, opts.audience);
  }

  const auth = opts.authorization;
  if (!auth) {
    throw new Error('Missing authorization for report execution');
  }

  const res = await fetch(`${crm}/api/v1/reports/query`, {
    signal: AbortSignal.timeout(14000), redirect: 'error',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: auth,
    },
    body: JSON.stringify({
      querySpec: {
        entity: entityFromObjectType(query.objectType),
        columns: mapColumns(query.objectType, query.columns),
        filters: mapFilters(query.objectType, query.filters),
        groupBy: query.groupBy ? mapField(query.objectType, query.groupBy) : undefined,
        sortBy: query.sortBy ? mapField(query.objectType, query.sortBy) : undefined,
        sortDir: query.sortDir ?? 'desc',
        limit,
        offset,
      },
    }),
  });

  if (!res.ok) {
    if (res.status === 403 || res.status === 401) throw new NexusError('FORBIDDEN', 'Dataset access required', 403);
    throw new NexusError('REPORT_UNAVAILABLE', 'Report source unavailable', 503);
  }

  const body = (await res.json()) as {
    success?: boolean;
    data?: { columns?: string[]; rows?: Record<string, unknown>[]; total?: number };
  };
  if (body.success === false || !Array.isArray(body.data?.rows) || !Number.isSafeInteger(body.data.total) || body.data.total! < body.data.rows.length) {
    throw new NexusError('REPORT_UNAVAILABLE','Incomplete source results',503);
  }
  const rows = body.data.rows;
  const total = body.data.total!;
  return { rows: projectColumns(rows, query), total };
}

function projectColumns(rows: Record<string, unknown>[], query: ReportQuery) {
  if (!query.columns.length) return rows;
  return rows.map(row => Object.fromEntries(query.columns.map(key => {
    const field = mapField(query.objectType, key);
    return [key, Object.hasOwn(row, field) ? row[field] : null];
  })));
}

const ANALYTICS_TIMEOUT_MS = 4000;

/** Root URL of analytics-service, whatever suffix ANALYTICS_SERVICE_URL carries. */
function analyticsServiceBase(): string {
  const raw = process.env.ANALYTICS_SERVICE_URL ?? 'http://localhost:3008/api/v1/analytics';
  const idx = raw.indexOf('/api/v1');
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

/**
 * The year a revenue report covers: an explicit `year` filter when the report has
 * one, otherwise the current year.
 *
 * The revenue summary requires `year` and rejects a call without it, which was
 * one more reason revenue reports always came back empty.
 */
function revenueYear(query: ReportQuery): number {
  const filter = query.filters.find((f) => f.field === 'year' && f.operator === 'eq');
  const parsed = filter ? Number(filter.value) : Number.NaN;
  return Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2100
    ? parsed
    : new Date().getUTCFullYear();
}

/**
 * Pipeline and revenue summaries from analytics-service.
 *
 * Uses the internal routes with `x-service-token` + `x-tenant-id`. The previous
 * implementation requested the public `/analytics/*` routes with
 * `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}`; that token is a shared
 * secret, not a JWT, so the JWT preHandler answered 401, the 401 was swallowed
 * here, and every analytics-backed report and dashboard came back empty while
 * looking healthy.
 *
 * A failure now throws. Callers isolate one report's failure from the rest (the
 * schedule runner logs it and still advances `nextRunAt`), so an operator sees
 * the error instead of a silently empty report.
 */
async function executeAnalyticsReport(
  tenantId: string,
  query: ReportQuery,
  limit: number,
  offset: number
): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const isPipeline = query.objectType === 'pipeline_analytics';
  const path = isPipeline
    ? '/api/v1/internal/analytics/pipeline/summary'
    : '/api/v1/internal/analytics/revenue/summary';

  const body = await callInternalService<{
    data?: Record<string, unknown> | Record<string, unknown>[];
  }>({
    service: 'analytics-service',
    baseUrl: analyticsServiceBase(),
    path,
    tenantId,
    query: isPipeline ? {} : { year: revenueYear(query) },
    timeoutMs: ANALYTICS_TIMEOUT_MS,
  });

  const raw = body.data;
  // A missing/malformed response leaves raw undefined → zero rows, NOT a fake
  // [{}] null row that would report total:1.
  const rows = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  // `year` and `quarter` select the period; they are not columns on a summary
  // row, so filtering by them here would drop every row.
  const rowFilters = query.filters.filter(
    (filter) => filter.field !== 'year' && filter.field !== 'quarter'
  );
  const filtered = applyFiltersInMemory(rows, rowFilters, query.objectType);
  const total = filtered.length;
  const slice = filtered.slice(offset, offset + limit);
  const projected = slice.map((r) =>
    Object.fromEntries(
      query.columns.map((col) => [col, r[col] ?? r[mapField(query.objectType, col)] ?? null])
    )
  );
  return { rows: projected, total };
}

/**
 * Run a report with no end-user JWT (scheduled runs, background deliveries).
 *
 * Uses CRM's internal report route, which runs the same query engine as the
 * public `/api/v1/reports/query` behind the service-token gate and takes the
 * tenant from `x-tenant-id`. This path used to reach CRM's deals-only internal
 * endpoint and fail open with an empty result flagged `degraded` for every other
 * dataset, so a scheduled contacts report was always blank.
 */
async function executeReportViaServiceToken(
  crm: string,
  tenantId: string,
  query: ReportQuery,
  limit: number,
  offset: number,
  audience?: Actor[]
): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const body = await callInternalService<{
    data?: { columns?: string[]; rows?: Record<string, unknown>[]; total?: number };
  }>({
    service: 'crm-service',
    baseUrl: crm,
    path: '/api/v1/internal/reporting/query',
    method: 'POST',
    tenantId,
    body: {
      audience,
      querySpec: {
        entity: entityFromObjectType(query.objectType),
        columns: mapColumns(query.objectType, query.columns),
        filters: mapFilters(query.objectType, query.filters),
        groupBy: query.groupBy ? mapField(query.objectType, query.groupBy) : undefined,
        sortBy: query.sortBy ? mapField(query.objectType, query.sortBy) : undefined,
        sortDir: query.sortDir ?? 'desc',
        limit,
        offset,
      },
    },
  });

  if (!Array.isArray(body?.data?.rows) || !Number.isSafeInteger(body.data.total) || body.data.total! < body.data.rows.length) {
    throw new NexusError('REPORT_UNAVAILABLE','Scheduled source results incomplete',503);
  }
  return { rows: projectColumns(body.data.rows, query), total: body.data.total! };
}

function applyFiltersInMemory(
  rows: Record<string, unknown>[],
  filters: ReportFilter[],
  objectType: ReportQuery['objectType']
): Record<string, unknown>[] {
  return rows.filter((row) =>
    filters.every((f) => {
      const field = mapField(objectType, f.field);
      const actual = row[field] ?? row[f.field];
      const val = f.value;
      switch (f.operator) {
        case 'eq':
          return String(actual) === String(val ?? '');
        case 'neq':
          return String(actual) !== String(val ?? '');
        case 'contains':
          return String(actual ?? '').toLowerCase().includes(String(val ?? '').toLowerCase());
        case 'gt':
          return Number(actual) > Number(val);
        case 'lt':
          return Number(actual) < Number(val);
        case 'gte':
          return Number(actual) >= Number(val);
        case 'lte':
          return Number(actual) <= Number(val);
        case 'in':
          return String(val)
            .split(',')
            .map((s) => s.trim())
            .includes(String(actual));
        case 'isNull':
          return actual === null || actual === undefined;
        case 'isNotNull':
          return actual !== null && actual !== undefined;
        default:
          return true;
      }
    })
  );
}

/**
 * Serialize one CSV cell. Neutralizes spreadsheet formula injection by prefixing
 * a single quote to any value that begins with =, +, -, @, tab or CR (the
 * characters Excel/Sheets treat as the start of a formula), then applies
 * standard RFC-4180 quoting for embedded commas/quotes/newlines.
 */
export function csvCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  let str = String(val);
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

export async function exportToCsv(rows: Record<string, unknown>[], columns: string[]): Promise<string> {
  const header = columns.map((c) => csvCell(c)).join(',');
  const lines = rows.map((row) => columns.map((col) => csvCell(row[col])).join(','));
  return [header, ...lines].join('\n');
}
