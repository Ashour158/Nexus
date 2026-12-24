import { exportLabels } from '@nexus/service-utils';
import type { DataPrisma } from '../prisma.js';
import { serializeCsv } from '../lib/csv.js';

// Generic list-response envelope. Source services are inconsistent: some return
// the array at the top level (`data`), some nest it (`data.data`, `data.rows`,
// `data.items`), and pagination metadata sits either at the top level or inside
// the `data`/`pagination` container. extractRows/pageMeta normalise all of them.
type AnyBody = Record<string, unknown> & {
  data?: unknown;
  rows?: unknown;
  items?: unknown;
  pagination?: unknown;
};

function authHeaders(authToken: string | undefined): Record<string, string> {
  // Export runs on behalf of the requesting user against each source service's
  // end-user-gated list routes, so forward the caller's JWT (they hold
  // <module>:read). Never substitute a service credential.
  if (authToken && authToken.trim()) {
    return { Authorization: authToken.startsWith('Bearer ') ? authToken : `Bearer ${authToken}` };
  }
  throw new Error('An authenticated user is required for export.');
}

// ── Module → source-service routing ────────────────────────────────────────
// Each module's list data lives on a different microservice. `path` is the
// endpoint segment after `/api/v1/` (usually equal to the module key, but a few
// diverge, e.g. knowledge → knowledge/articles).
interface ModuleRoute {
  baseUrl: () => string;
  path: string;
  /** Service that owns the rows, named in errors so an operator knows who to ask. */
  service: string;
}

const crmUrl = () => process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
const financeUrl = () => process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3002';
const ticketUrl = () => process.env.TICKET_SERVICE_URL ?? 'http://localhost:3029';
const campaignUrl = () => process.env.CAMPAIGN_SERVICE_URL ?? 'http://localhost:3025';
const knowledgeUrl = () => process.env.KNOWLEDGE_SERVICE_URL ?? 'http://localhost:3023';

const MODULE_ROUTES: Record<string, ModuleRoute> = {
  // CRM service (3001)
  leads: { baseUrl: crmUrl, path: 'leads', service: 'crm-service' },
  contacts: { baseUrl: crmUrl, path: 'contacts', service: 'crm-service' },
  accounts: { baseUrl: crmUrl, path: 'accounts', service: 'crm-service' },
  deals: { baseUrl: crmUrl, path: 'deals', service: 'crm-service' },
  activities: { baseUrl: crmUrl, path: 'activities', service: 'crm-service' },
  tasks: { baseUrl: crmUrl, path: 'activities', service: 'crm-service' },
  notes: { baseUrl: crmUrl, path: 'notes', service: 'crm-service' },
  commissions: { baseUrl: () => process.env.INCENTIVE_SERVICE_URL ?? 'http://localhost:3024', path: 'commission/statements', service: 'incentive-service' },
  subscriptions: { baseUrl: financeUrl, path: 'subscriptions', service: 'finance-service' },
  // Finance service (3002)
  quotes: { baseUrl: financeUrl, path: 'quotes', service: 'finance-service' },
  rfqs: { baseUrl: financeUrl, path: 'rfqs', service: 'finance-service' },
  invoices: { baseUrl: financeUrl, path: 'invoices', service: 'finance-service' },
  orders: { baseUrl: financeUrl, path: 'orders', service: 'finance-service' },
  products: { baseUrl: financeUrl, path: 'products', service: 'finance-service' },
  contracts: { baseUrl: financeUrl, path: 'contracts', service: 'finance-service' },
  // Ticket service (3029)
  tickets: { baseUrl: ticketUrl, path: 'tickets', service: 'ticket-service' },
  // Campaign service (3025)
  campaigns: { baseUrl: campaignUrl, path: 'campaigns', service: 'campaign-service' },
  // Knowledge service (3023) — list lives under /knowledge/articles
  knowledge: { baseUrl: knowledgeUrl, path: 'knowledge/articles', service: 'knowledge-service' },
};

// The normal list route applies row sharing and field masks. Keep its masks
// intact and exclude nested records, internal metadata and custom fields.
const EXPORT_COLUMNS: Record<string, string[]> = {
  subscriptions: ['id', 'accountId', 'contractId', 'planName', 'status', 'quantity', 'currency', 'unitPrice', 'billingPeriod', 'nextBillingDate', 'startDate', 'endDate', 'mrr', 'arr'],
  commissions: ['id', 'ownerId', 'dealId', 'periodMonth', 'basis', 'baseAmount', 'ratePercent', 'currency', 'commissionAmount', 'status', 'approvedAt', 'paidAt', 'adjustmentDue', 'holdReason', 'updatedAt'],
  quotes: ['id', 'quoteNumber', 'name', 'status', 'accountId', 'dealId', 'ownerId', 'currency', 'subtotal', 'taxAmount', 'total', 'validUntil', 'sentAt', 'acceptedAt'],
  orders: ['id', 'orderNumber', 'name', 'status', 'accountId', 'quoteId', 'ownerId', 'currency', 'total', 'orderedAt', 'expectedFulfillmentAt', 'fulfilledAt', 'cancelledAt'],
  invoices: ['id', 'invoiceNumber', 'status', 'accountId', 'accountName', 'issuerName', 'orderId', 'orderNumber', 'currency', 'subtotal', 'discountAmount', 'taxAmount', 'total', 'paidAmount', 'creditedAmount', 'netPayableAmount', 'pendingChequeAmount', 'withholdingAmount', 'outstandingAmount', 'issuedAt', 'dueDate', 'sentAt', 'paidAt', 'clearedAt', 'voidedAt'],
  rfqs: ['id', 'rfqNumber', 'title', 'status', 'accountId', 'dealId', 'ownerId', 'currency', 'requiredByDate', 'convertedQuoteId'],
  products: ['id', 'sku', 'name', 'type', 'category', 'currency', 'listPrice', 'billingType', 'billingPeriod', 'isActive'],
  contracts: ['id', 'contractNumber', 'name', 'status', 'accountId', 'ownerId', 'currency', 'totalValue', 'startDate', 'endDate', 'signedAt', 'autoRenew'],
  campaigns: ['id', 'name', 'type', 'status', 'ownerId', 'scheduledAt', 'startedAt', 'completedAt'],
  knowledge: ['id', 'categoryId', 'title', 'slug', 'status', 'authorId', 'version', 'publishedAt', 'updatedAt'],
  notes: ['id', 'authorId', 'isPinned', 'accountId', 'contactId', 'leadId', 'dealId', 'createdAt', 'updatedAt'],
  tasks: ['id', 'accountId', 'subject', 'status', 'priority', 'ownerId', 'dueDate', 'completedAt', 'createdAt', 'updatedAt'],
  activities: ['id', 'accountId', 'type', 'subject', 'status', 'priority', 'ownerId', 'dueDate', 'completedAt', 'createdAt', 'updatedAt'],
  tickets: ['id', 'number', 'subject', 'status', 'priority', 'assigneeId', 'createdAt', 'updatedAt'],
  leads: ['id', 'code', 'firstName', 'lastName', 'email', 'phone', 'company', 'jobTitle', 'status', 'source', 'rating', 'ownerId', 'createdAt', 'updatedAt'],
  contacts: ['id','firstName','lastName','email','phone','accountId','ownerId','createdAt','updatedAt','jobTitle','department','country','city','mobile','doNotCall','doNotEmail'],
  accounts: ['id','code','name','industry','phone','website','ownerId','createdAt','updatedAt','email','legalName','tradeName','subIndustry','country','city','address','zipCode','currency','annualRevenue','employeeCount','description','status','tier','type','parentAccountId','accountKind'],
  deals: ['id', 'name', 'accountId', 'ownerId', 'pipelineId', 'stageId', 'amount', 'currency', 'probability', 'status', 'expectedCloseDate', 'createdAt', 'updatedAt'],
};

function resolveRoute(module: string): ModuleRoute {
  // Default: assume the module key maps 1:1 to a CRM list endpoint. Keeps the
  // service additive/forgiving for CRM modules not yet enumerated above.
  return MODULE_ROUTES[module] ?? { baseUrl: crmUrl, path: module, service: 'crm-service' };
}

/**
 * Modules a scheduled run can export with no user token.
 *
 * A scheduled run has no user behind it, so it can only read through an internal route
 * that takes its tenant from a header. None of the module list routes are that: they
 * authorise a person by JWT and read the tenant from that JWT, so the mesh token is a
 * 401. The internal search-source routes crm, finance and knowledge expose are cursor
 * feeds of index documents with a projected field set, so an export built on them would
 * silently drop columns — not an export source.
 *
 * Empty on purpose. Each module gets an entry here as its internal read route lands;
 * until then a scheduled export of that module is refused before it reads anything,
 * and the run says which module, which service and why. One route per service, calling
 * the same function the user route calls, is the deferred post-launch work.
 */
export const SCHEDULED_EXPORT_SOURCES: Record<string, { route: string }> = {};

export interface ScheduledExportSupport {
  supported: boolean;
  service: string;
  reason?: string;
}

/** Whether a scheduled (no-user) export of this module can read anything at all. */
export function scheduledExportSupport(module: string): ScheduledExportSupport {
  const route = resolveRoute(module);
  if (Object.hasOwn(SCHEDULED_EXPORT_SOURCES, module)) return { supported: true, service: route.service };
  return {
    supported: false,
    service: route.service,
    reason: `${route.service} exposes no internal read route for module "${module}"; its list routes require a user JWT and a scheduled run has no user`,
  };
}

/** Pull the first array we can find, tolerating every known envelope shape. */
function extractRows(body: AnyBody): Record<string, unknown>[] | null {
  const d = body?.data as AnyBody | unknown[] | undefined;
  const candidates: unknown[] = [
    body?.data,
    (d as AnyBody | undefined)?.data,
    (d as AnyBody | undefined)?.rows,
    (d as AnyBody | undefined)?.items,
    body?.rows,
    body?.items,
  ];
  for (const c of candidates) {
    if (Array.isArray(c)) return c as Record<string, unknown>[];
  }
  // Nothing in the body looks like a row list. That is not an empty result: it is a
  // source whose envelope we do not understand, and returning [] here would write an
  // empty export that looks like a successful one.
  return null;
}

interface PageMeta {
  page?: number;
  limit?: number;
  total?: number;
  totalPages?: number;
  hasNextPage?: boolean;
}

/** Locate pagination metadata wherever the source service placed it. */
function pageMeta(body: AnyBody): PageMeta {
  const containers = [
    (body?.data as AnyBody | undefined)?.pagination,
    body?.pagination,
    body?.data,
    body,
  ];
  const meta: PageMeta = {};
  const keys = ['page', 'limit', 'total', 'totalPages', 'hasNextPage'] as const;
  for (const c of containers) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
    const obj = c as Record<string, unknown>;
    for (const k of keys) {
      if (meta[k] === undefined && typeof obj[k] !== 'undefined') {
        (meta as Record<string, unknown>)[k] = obj[k];
      }
    }
  }
  return meta;
}

export type ExportFormat = 'csv' | 'json';

export interface ExportResult {
  format: ExportFormat;
  rowCount: number;
  /** CSV text or a JSON string, ready to stream or persist. */
  payload: string;
  contentType: string;
}

/**
 * Page through a module's owning list service and collect every row, tolerating
 * every known envelope + pagination shape. Shared by the CSV and JSON export
 * paths and by the scheduled-export poller.
 */
async function fetchAllRows(
  module: string,
  filters: Record<string, unknown> | undefined,
  authToken: string | undefined
): Promise<Record<string, unknown>[]> {
  const route = resolveRoute(module);
  if (!Object.hasOwn(MODULE_ROUTES, module)) throw new Error('Unsupported export module.');
  const base = route.baseUrl().replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  const deadline = Date.now() + 60_000;
  // List endpoints commonly cap `limit` (crm: >100 → 422), so page at 100.
  const pageSize = 100;
  const maxPages = 1000; // safety cap → ≤100k rows, prevents runaway loops
  let page = 1;
  let hasMore = true;
  const rows: Record<string, unknown>[] = [];

  while (hasMore && page <= maxPages) {
    if (Date.now() > deadline) throw new Error('Export timed out. Narrow your filters.');
    const params = new URLSearchParams();
    params.set('page', String(page));
    params.set('limit', String(pageSize));
    for (const [k, v] of Object.entries(filters ?? {})) {
      // Skip empty / sentinel filters — an empty string or 'ALL' forwarded to
      // a source service's `.enum().optional()` query schema would 422.
      if (v === undefined || v === null || v === '' || v === 'ALL') continue;
      if (['page', 'limit', 'view', 'includeDeleted', 'tenantId'].includes(k)) continue;
      params.set(k, String(v));
    }

    if (module === 'tasks') params.set('type', 'TASK');
    const res = await fetch(`${base}/api/v1/${route.path}?${params.toString()}`, {
      headers: authHeaders(authToken), redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Export fetch failed for module ${module} (status ${res.status})`);
    }
    const body = (await res.json()) as AnyBody;
    const pageRows = extractRows(body);
    if (pageRows === null) {
      throw new Error(
        `Export source for module ${module} returned no recognisable row list (status ${res.status}); refusing to write an empty export`
      );
    }
    if (body.success === false || rows.length + pageRows.length > 100_000) throw new Error('Unable to prepare a complete export.');
    rows.push(...pageRows);

    // Decide whether another page exists, tolerating varied pagination:
    // explicit flag → totalPages → total/limit math → else single page.
    const meta = pageMeta(body);
    if (typeof meta.hasNextPage === 'boolean') {
      hasMore = meta.hasNextPage;
    } else if (typeof meta.totalPages === 'number') {
      hasMore = page < meta.totalPages;
    } else if (typeof meta.total === 'number') {
      const limit = typeof meta.limit === 'number' ? meta.limit : pageSize;
      hasMore = page * limit < meta.total;
    } else {
      hasMore = false; // unpaginated endpoint returned the full array
    }
    page += 1;
  }

  if (hasMore) throw new Error('Too many records. Narrow your filters.');
  return rows;
}

// Read only fields that still exist on the active module, with the caller's
// settings and data permissions. Never enumerate the stored JSON keys.
async function customRecords(tenantId: string, moduleId: unknown, token?: string) {
  if (typeof moduleId !== 'string' || !/^c[a-z0-9]{8,63}$/.test(moduleId)) throw new Error('Invalid module ID.');
  const base = (process.env.METADATA_SERVICE_URL ?? 'http://localhost:3004').replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  const get = async (suffix: string) => {
    const response = await fetch(base + '/api/v1/custom-modules/' + moduleId + suffix, {
      headers: authHeaders(token), redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json();
    if (!response.ok || body?.success !== true) throw new Error('Custom module unavailable.');
    return body;
  };
  const { data: mod } = await get('');
  if (!mod?.isActive || mod.id !== moduleId || mod.tenantId !== tenantId) throw new Error('Module unavailable.');
  const { data: fields } = await get('/fields');
  if (!Array.isArray(fields) || fields.length > 60 || fields.some(field =>
    field.tenantId !== tenantId || field.moduleId !== moduleId || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(field.apiName))) {
    throw new Error('Invalid module fields.');
  }
  const names: string[] = fields.filter(field => ['TEXT', 'NUMBER', 'BOOLEAN', 'DATE', 'DATETIME', 'PICKLIST'].includes(field.type))
    .map(field => field.apiName);
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const deadline = Date.now() + 45_000;
  for (let page = 1; ; page++) {
    if (page > 50 || Date.now() > deadline) throw new Error('Custom exports are limited to 5,000 records.');
    const { data, pagination } = await get('/records?pageSize=100&page=' + page);
    if (!Array.isArray(data) || !Number.isInteger(pagination?.totalPages) || pagination.page !== page) {
      throw new Error('Custom records unavailable.');
    }
    for (const row of data) {
      if (row.tenantId !== tenantId || row.moduleId !== moduleId || !row.id || seen.has(row.id)) {
        throw new Error('Custom records changed or unavailable.');
      }
      seen.add(row.id);
      const record: Record<string, unknown> = { id: row.id, updatedAt: row.updatedAt };
      for (const name of names) {
        const value = row.data?.[name];
        record['field.' + name] = ['string', 'number', 'boolean'].includes(typeof value) ? value : null;
      }
      rows.push(record);
    }
    if (page >= pagination.totalPages) {
      if (pagination.total !== rows.length) throw new Error('Custom records changed during export.');
      break;
    }
  }
  return { rows, columns: ['id', 'updatedAt', ...names.map(name => 'field.' + name)] };
}

export function createExportService(_prisma: DataPrisma) {
  return {
    /** Legacy CSV-only entry point (kept for the existing /export/:module route). */
    async exportCsv(
      tenantId: string,
      module: string,
      filters: Record<string, unknown> | undefined,
      columns: string[] | undefined,
      authToken?: string
    ) {
      const result = await this.exportData(tenantId, module, filters, columns, 'csv', authToken);
      return result.payload;
    },

    /**
     * Export a module's rows in the requested format. `csv` runs through the
     * injection-safe serializer; `json` emits a pretty-printed array. Returns
     * the payload plus a row count so scheduled runs can record it.
     */
    async exportData(
      tenantId: string,
      module: string,
      filters: Record<string, unknown> | undefined,
      columns: string[] | undefined,
      format: ExportFormat,
      authToken?: string,
      actor?: { sub: string; roles?: string[] },
      requestedIds?: string[],
    ): Promise<ExportResult> {
      // The statement list accepts ownerId as a filter. Only admins may
      // export for other owners, even when a caller forges that filter.
      if (module === 'commissions') {
        if (!actor?.sub) throw new Error('Commission export requires an authenticated actor.');
        if (!actor.roles?.some(role => role.toLowerCase() === 'admin')) filters = { ...filters, ownerId: actor.sub };
      }
      const custom = module === 'custom-records' ? await customRecords(tenantId, filters?.moduleId, authToken) : undefined;
      const nameFields = [
        ['ownerId', 'ownerName', 'user'], ['assigneeId', 'assigneeName', 'user'],
        ['accountId', 'accountName', 'account'], ['dealId', 'dealName', 'deal'],
      ] as const;
      const baseFields = custom?.columns ?? (Object.hasOwn(EXPORT_COLUMNS, module) ? EXPORT_COLUMNS[module] : undefined);
      const references = nameFields.filter(([key]) => baseFields?.includes(key));
      const allowed = baseFields && [...new Set([...baseFields, ...references.map(([, name]) => name)])];
      if (allowed) {
        if (columns?.some(column => !allowed.includes(column))) throw new Error('Unsupported export field.');
        if (!columns?.length) columns = allowed;
      }
      let rows = custom?.rows ?? await fetchAllRows(module, filters, authToken);
      if (module === 'commissions' && (rows.length >= 500 || (filters?.ownerId && rows.some(row => row.ownerId !== filters?.ownerId)))) {
        throw new Error('Cannot confirm the complete statement selection. Narrow the filters.');
      }
      if (rows.some(row => row.tenantId != null && row.tenantId !== tenantId)) {
        throw new Error('Workspace mismatch during export.');
      }

      // Resolve the exact selection only against the actor's authorized list.
      // A disappeared row or ambiguous ID must never broaden the download.
      if (requestedIds !== undefined) {
        const wanted = new Set(requestedIds);
        const selected = rows.filter(row => typeof row.id === 'string' && wanted.has(row.id));
        if (!wanted.size || wanted.size !== requestedIds.length || selected.length !== wanted.size ||
            new Set(selected.map(row => row.id)).size !== wanted.size) {
          throw new Error('Selection changed or inaccessible. Refresh before exporting.');
        }
        rows = selected;
      }

      // CRM leads currently have an immutable ID but no persisted sequence
      // code. Use the same stable reference in CSV and workbook projections.
      if (module === 'leads') {
        rows = rows.map(row => ({ ...row, code: row.code ?? (row.id ? 'LEAD-' + row.id : null) }));
      }
      await Promise.all(references.map(async ([key, name, kind]) => {
        if (!columns?.includes(name)) return;
        const token = authToken?.startsWith('Bearer ') ? authToken : authToken ? 'Bearer ' + authToken : '';
        const labels = await exportLabels(tenantId, token, kind, rows.filter(r => !r[name]).map(r => r[key]));
        for (const row of rows) {
          if (row[key] && !row[name]) row[name] = labels.get(String(row[key])) ?? 'Unavailable';
        }
      }));
      if (format === 'json') {
        const projected =
          columns && columns.length > 0
            ? rows.map((row) => {
                const out: Record<string, unknown> = {};
                for (const c of columns) out[c] = row[c] ?? null;
                return out;
              })
            : rows;
        return {
          format: 'json',
          rowCount: rows.length,
          payload: JSON.stringify(projected, null, 2),
          contentType: 'application/json',
        };
      }

      const selectedColumns =
        columns && columns.length > 0
          ? columns
          : Array.from(
              rows.reduce((acc, row) => {
                for (const key of Object.keys(row)) acc.add(key);
                return acc;
              }, new Set<string>())
            );

      // serializeCsv handles null/undefined/object coercion and CSV escaping.
      return {
        format: 'csv',
        rowCount: rows.length,
        payload: serializeCsv(rows, selectedColumns),
        contentType: 'text/csv',
      };
    },
  };
}
