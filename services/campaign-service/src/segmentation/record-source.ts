import { authorization } from '../caller.js';
/**
 * Where segment records come from.
 *
 * A segment never reads another service's tables. It asks the service that owns
 * the module for that module's records, through the same HTTP surface a user
 * would use, with the internal service token. That keeps the service boundary
 * and means a segment can only see records the tenant can see.
 *
 * The source returns candidate records; the matching itself is done by
 * `matchesDefinition` in this service, so preview, evaluation and the stored
 * members always agree.
 */
import type { SegmentModule } from './definition.js';

export interface SegmentRecordSource {
  /** Candidate records for a module in a tenant. */
  list(tenantId: string, module: SegmentModule, hideDenied?: boolean): Promise<Array<Record<string, unknown>>>;
}

export interface SegmentFieldCatalog {
  /** Field names a segment may reference on a module: base fields are added by the caller. */
  fieldsFor(tenantId: string, module: SegmentModule): Promise<string[]>;
}

/** How many records one evaluation will consider. Named, not silent. */
export const MAX_CANDIDATES_PER_MODULE = 5000;
const PAGE_SIZE = 100;

const MODULE_BASE_URL: Record<SegmentModule, () => string | undefined> = {
  lead: () => process.env.CRM_SERVICE_URL,
  contact: () => process.env.CONTACTS_SERVICE_URL ?? process.env.CRM_SERVICE_URL,
  account: () => process.env.ACCOUNTS_SERVICE_URL ?? process.env.CRM_SERVICE_URL,
  deal: () => process.env.DEALS_SERVICE_URL ?? process.env.CRM_SERVICE_URL,
};

const MODULE_PATH: Record<SegmentModule, string> = {
  lead: '/api/v1/leads',
  contact: '/api/v1/contacts',
  account: '/api/v1/accounts',
  deal: '/api/v1/deals',
};

function extractRows(body: unknown, page: number): { rows: Array<Record<string, unknown>>; more: boolean } {
  const outer = body as Record<string, any> | null;
  const payload = outer?.data ?? outer;
  const rows = Array.isArray(payload) ? payload : payload?.data ?? payload?.items;
  if (!Array.isArray(rows)) throw new Error('Unexpected CRM list response');
  const meta = Array.isArray(payload) ? outer?.pagination ?? outer : payload.pagination ?? payload;
  // Sharing rules can hide every row on an intermediate page.
  const more = typeof meta?.hasNextPage === 'boolean' ? meta.hasNextPage
    : page < Number(meta?.totalPages ?? Math.ceil(Number(meta?.total ?? 0) / PAGE_SIZE));
  return { rows, more };
}

export function createHttpRecordSource(): SegmentRecordSource {
  return {
    async list(tenantId, module, hideDenied = false) {
      const base = MODULE_BASE_URL[module]?.();
      if (!base) {
        throw new Error(`No service URL configured for module "${module}" (set the owning service's *_SERVICE_URL)`);
      }
      const path = MODULE_PATH[module];
      const rows: Array<Record<string, unknown>> = [];
      for (let page = 1; page <= Math.ceil(MAX_CANDIDATES_PER_MODULE / PAGE_SIZE); page += 1) {
        const url = `${base.replace(/\/$/, '')}${path}?page=${page}&limit=${PAGE_SIZE}`;
        const response = await fetch(url, {
          signal: AbortSignal.timeout(10000), headers: {
            authorization: authorization(),
            'x-tenant-id': tenantId,
          },
        });
        if (hideDenied && response.status === 403) return [];
        if (!response.ok) {
          throw new Error(`${module} record source returned ${response.status} for ${path}`);
        }
        const { rows: pageRows, more } = extractRows(await response.json(), page);
        rows.push(...(module === 'contact'
          ? pageRows.map(row => ({ ...row, title: row.jobTitle ?? row.title }))
          : pageRows));
        if (more && (rows.length >= MAX_CANDIDATES_PER_MODULE || page === Math.ceil(MAX_CANDIDATES_PER_MODULE / PAGE_SIZE))) {
          throw new Error('Audience too large to evaluate safely. Narrow the source before replacing membership.');
        }
        if (!more || rows.length >= MAX_CANDIDATES_PER_MODULE) break;
      }
      return rows.slice(0, MAX_CANDIDATES_PER_MODULE);
    },
  };
}

export function createMetadataFieldCatalog(): SegmentFieldCatalog {
  return {
    async fieldsFor(tenantId, module) {
      const base = process.env.METADATA_SERVICE_URL;
      if (!base) return [];
      try {
        const response = await fetch(
          `${base.replace(/\/$/, '')}/api/v1/custom-fields?entityType=${module}`,
          {
            signal: AbortSignal.timeout(10000), headers: {
              authorization: authorization(),
              'x-tenant-id': tenantId,
            },
          }
        );
        if (!response.ok) return [];
        const body: any = await response.json();
        const rows: any[] = Array.isArray(body) ? body : body?.data ?? body?.data?.items ?? [];
        return rows
          .map((r) => r?.apiKey)
          .filter((n): n is string => typeof n === 'string' && n.length > 0);
      } catch {
        // A metadata outage must not silently widen what a segment may reference.
        return [];
      }
    },
  };
}
