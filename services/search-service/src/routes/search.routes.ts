import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { MeiliSearch, SearchParams } from 'meilisearch';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, ValidationError, requirePermission, checkPermission } from '@nexus/service-utils';
import { ACCOUNTS_INDEX } from '../indexes/accounts.index.js';
import { CONTACTS_INDEX } from '../indexes/contacts.index.js';
import { DEALS_INDEX } from '../indexes/deals.index.js';
import { LEADS_INDEX } from '../indexes/leads.index.js';
import { ACTIVITIES_INDEX } from '../indexes/activities.index.js';
import { QUOTES_INDEX } from '../indexes/quotes.index.js';
import { KB_ARTICLES_INDEX } from '../indexes/kb-articles.index.js';
import type { SearchPrisma } from '../prisma.js';
import { recordRecentSearch } from './saved-search.routes.js';
import {
  FilterQuerySchema,
  type FilterQuery,
  buildIndexFilter,
  buildIndexSort,
  assertSortable,
} from '../lib/search-filters.js';

// All searchable entity types → their Meilisearch index uid. The four primary
// entities are always part of the default global search; the additional types
// are opt-in via the `type` query parameter (kept additive so existing
// consumers of `/search` see unchanged shape/behavior).
const INDEX_BY_TYPE = {
  deals: DEALS_INDEX,
  contacts: CONTACTS_INDEX,
  accounts: ACCOUNTS_INDEX,
  leads: LEADS_INDEX,
  activities: ACTIVITIES_INDEX,
  quotes: QUOTES_INDEX,
  kb_articles: KB_ARTICLES_INDEX,
} as const;

type SearchType = keyof typeof INDEX_BY_TYPE;

// Each searchable entity → the permission a caller must hold to see its hits in
// the unified `/search` response. This mirrors the per-entity route gates below
// (RR-H1): the unified endpoint returns PII (emails/phones on contacts, accounts
// and leads), so every entity must be authorised independently rather than
// gating the whole endpoint on a single permission.
const PERMISSION_BY_TYPE: Record<SearchType, string> = {
  deals: PERMISSIONS.DEALS.READ,
  contacts: PERMISSIONS.CONTACTS.READ,
  accounts: PERMISSIONS.ACCOUNTS.READ,
  leads: PERMISSIONS.LEADS.READ,
  activities: PERMISSIONS.ACTIVITIES.READ,
  quotes: PERMISSIONS.QUOTES.READ,
  kb_articles: PERMISSIONS.KNOWLEDGE.READ,
};

const DEFAULT_TYPES: SearchType[] = ['deals', 'contacts', 'accounts', 'leads'];

const SearchQuerySchema = z.object({
  q: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  page: z.coerce.number().int().min(1).default(1),
});

// Comma-separated `type` filter, e.g. `?type=deals,quotes`. Absent → default
// four primary entities so existing callers are unaffected.
const TypeFilterSchema = z
  .string()
  .optional()
  .transform((raw) => (raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : undefined))
  .pipe(z.array(z.enum(Object.keys(INDEX_BY_TYPE) as [SearchType, ...SearchType[]])).optional());

/**
 * Assemble Meilisearch search options for one index. `filter` (tenant-scoped)
 * and pagination are always present; `sort` is only included when a valid,
 * index-supported sort was requested, so the default path is byte-identical to
 * the pre-filter behavior.
 */
function searchOpts(filter: string, limit: number, offset: number, sort?: string[]): SearchParams {
  const opts: SearchParams = { filter, limit, offset };
  if (sort) opts.sort = sort;
  return opts;
}

// The index is tenant-wide and cannot enforce a live sharing decision or
// decrypt contacts. Query the same scoped lists and project only hit fields.
async function recordSearch(type: SearchType, authorization: string | undefined, q: string,
  limit: number, page: number, filters: FilterQuery) {
  const base = type === 'quotes' ? process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002'
    : process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001';
  if (!authorization) throw new ValidationError('Sign in to search records');
  const url = new URL('/api/v1/' + type, base);
  const params = new URLSearchParams({ search:q, limit:String(limit), page:String(page) });
  for (const [key,value] of Object.entries(filters)) {
    if (value !== undefined && key !== 'sortOrder') params.set(key,String(value));
  }
  if (filters.sortBy) params.set('sortDir', filters.sortOrder);
  url.search = params.toString();
  const res = await fetch(url,{ headers:{authorization}, redirect:'error',signal:AbortSignal.timeout(6000) });
  if (res.status === 403) return {hits:[],estimatedTotalHits:0};
  if (!res.ok) throw Object.assign(new Error('Record search unavailable'), {statusCode:503});
  const payload = (await res.json() as {data:{data:Record<string,unknown>[];total:number}}).data;
  const hits = payload.data.map(row => {
    const hit:Record<string,unknown> = {};
    for (const k of ['id','firstName','lastName','name','email','company','industry','website','stageId','currency','amount','quoteNumber','subject'])
      if (k in row) hit[k] = row[k];
    return hit;
  });
  return { hits, estimatedTotalHits: hits.length };
}

export async function registerSearchRoutes(
  app: FastifyInstance,
  client: MeiliSearch,
  prisma?: SearchPrisma
): Promise<void> {
  await app.register(async (r) => {
    // No blanket permission gate here (RR-H1): the global JWT preHandler already
    // authenticates the caller. Authorisation is enforced per entity below so a
    // caller only ever receives hits for the entity types they may read — a
    // `deals:read`-only user no longer sees contact/account/lead PII.
    r.get('/search', async (request, reply) => {
      const parsed = SearchQuerySchema.safeParse(request.query);
      if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
      const typeParsed = TypeFilterSchema.safeParse((request.query as { type?: string }).type);
      if (!typeParsed.success) throw new ValidationError('Invalid type filter', typeParsed.error.flatten());
      const filterParsed = FilterQuerySchema.safeParse(request.query);
      if (!filterParsed.success) throw new ValidationError('Invalid filter', filterParsed.error.flatten());
      const filters: FilterQuery = filterParsed.data;

      const jwt = request.user as JwtPayload;
      const perms = jwt.permissions ?? [];
      const canRead = (type: SearchType): boolean =>
        checkPermission(perms, PERMISSION_BY_TYPE[type]);

      const { q, limit, page } = parsed.data;
      const offset = (page - 1) * limit;

      const requestedTypes = typeParsed.data;

      // Record recent-search history (SRCH-09) fire-and-forget. Fully fail-open:
      // recordRecentSearch swallows its own errors, and we never await it so it
      // cannot slow the search response.
      if (prisma) {
        void recordRecentSearch(
          prisma,
          jwt.tenantId,
          jwt.sub,
          q,
          requestedTypes && requestedTypes.length === 1 ? requestedTypes[0] : undefined
        );
      }

      // Determine the set of indexes that will actually be queried (permitted +
      // requested) so sortBy is validated against a whitelist that reflects what
      // this specific request can sort on — an unknown/unsupported field is a
      // 400 rather than a silent no-op.
      const effectiveTypes = (requestedTypes && requestedTypes.length ? requestedTypes : DEFAULT_TYPES).filter(canRead);
      assertSortable(filters.sortBy, effectiveTypes.map((t) => INDEX_BY_TYPE[t]));

      // Default request (no `type`): preserve the original four-entity response
      // shape, but only for the entity types the caller may read (RR-H1). Keys
      // for un-permitted entities are returned empty so the shape stays stable
      // for existing clients while never leaking un-authorised rows/PII.
      if (!requestedTypes) {
        const empty = { hits: [] as unknown[], estimatedTotalHits: 0 };
        const runFor = (type: SearchType) => {
          if(type !== 'kb_articles') return recordSearch(type, request.headers.authorization,q,limit,page,filters);
          const uid = INDEX_BY_TYPE[type];
          return client.index(uid).search(
            q,
            searchOpts(
              buildIndexFilter(uid, jwt.tenantId, filters),
              limit,
              offset,
              buildIndexSort(uid, filters.sortBy, filters.sortOrder)
            )
          );
        };
        const customSearch = async () => {
          if (!request.headers.authorization || !checkPermission(perms, PERMISSIONS.DATA.READ)) return null;
          const base = process.env.METADATA_SERVICE_URL ?? 'http://localhost:3004';
          const params = new URLSearchParams({ q, limit: String(limit), offset: String(offset) });
          try {
            const res = await fetch(base + '/api/v1/custom-modules/search?' + params, {
              headers: { authorization: request.headers.authorization, 'x-tenant-id': jwt.tenantId },
              signal: AbortSignal.timeout(3000), redirect: 'error',
            });
            if (!res.ok) return { hits: [], total: 0, unavailable: true };
            const body = await res.json() as { data: { hits: unknown[]; total: number } };
            return { hits: body.data.hits, total: body.data.total, unavailable: false };
          } catch { return { hits: [], total: 0, unavailable: true }; }
        };
        const [deals, contacts, accounts, leads, custom] = await Promise.all([
          canRead('deals') ? runFor('deals') : empty,
          canRead('contacts') ? runFor('contacts') : empty,
          canRead('accounts') ? runFor('accounts') : empty,
          canRead('leads') ? runFor('leads') : empty,
          customSearch(),
        ]);
        return reply.send({
          success: true,
          data: {
            deals: deals.hits,
            contacts: contacts.hits,
            accounts: accounts.hits,
            leads: leads.hits,
            ...(custom && { custom: custom.hits, customUnavailable: custom.unavailable }),
            total:
              deals.estimatedTotalHits +
              contacts.estimatedTotalHits +
              accounts.estimatedTotalHits +
              leads.estimatedTotalHits + (custom?.total ?? 0),
          },
        });
      }

      // Explicit `type` filter: search only the requested indexes the caller is
      // permitted to read (RR-H1) and return a keyed map (still tenant-scoped
      // per index). Requested-but-unauthorised types are dropped rather than
      // returned, so no un-permitted hits/PII ever reach the caller.
      const requested = requestedTypes.length ? requestedTypes : DEFAULT_TYPES;
      const types = requested.filter(canRead);
      const results = await Promise.all(
        types.map((type) => {
          if(type !== 'kb_articles') return recordSearch(type, request.headers.authorization,q,limit,page,filters);
          const uid = INDEX_BY_TYPE[type];
          return client.index(uid).search(
            q,
            searchOpts(
              buildIndexFilter(uid, jwt.tenantId, filters),
              limit,
              offset,
              buildIndexSort(uid, filters.sortBy, filters.sortOrder)
            )
          );
        })
      );

      const data: Record<string, unknown> = {};
      let total = 0;
      types.forEach((type, i) => {
        data[type] = results[i].hits;
        total += results[i].estimatedTotalHits;
      });
      data.total = total;
      return reply.send({ success: true, data });
    });

    // ── Per-entity search endpoints ────────────────────────────────────────────
    // Each is gated on its own read permission (unchanged) and now honours the
    // documented filter/sort params, still always tenant-scoped.
    const registerEntity = (path: string, uid: SearchType, permission: string) => {
      r.get(`/search/${path}`, { preHandler: requirePermission(permission) }, async (request, reply) => {
        const parsed = SearchQuerySchema.safeParse(request.query);
        if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
        const filterParsed = FilterQuerySchema.safeParse(request.query);
        if (!filterParsed.success) throw new ValidationError('Invalid filter', filterParsed.error.flatten());
        const filters = filterParsed.data;
        const meiliUid = INDEX_BY_TYPE[uid];
        assertSortable(filters.sortBy, [meiliUid]);
        const jwt = request.user as JwtPayload;
        if (uid !== 'kb_articles') {
          const { q, limit, page } = parsed.data;
          const result = await recordSearch(uid, request.headers.authorization,q,limit,page,filters);
          return reply.send({success:true,data:result.hits});
        }
        const result = await client.index(meiliUid).search(
          parsed.data.q,
          searchOpts(
            buildIndexFilter(meiliUid, jwt.tenantId, filters),
            parsed.data.limit,
            (parsed.data.page - 1) * parsed.data.limit,
            buildIndexSort(meiliUid, filters.sortBy, filters.sortOrder)
          )
        );
        return reply.send({ success: true, data: result.hits });
      });
    };

    registerEntity('deals', 'deals', PERMISSIONS.DEALS.READ);
    registerEntity('contacts', 'contacts', PERMISSIONS.CONTACTS.READ);
    registerEntity('accounts', 'accounts', PERMISSIONS.ACCOUNTS.READ);
    registerEntity('activities', 'activities', PERMISSIONS.ACTIVITIES.READ);
    registerEntity('quotes', 'quotes', PERMISSIONS.QUOTES.READ);
    // Knowledge-base search. Uses SETTINGS.READ to mirror knowledge-service's
    // own permission model for KB content.
    registerEntity('kb', 'kb_articles', PERMISSIONS.KNOWLEDGE.READ);
  }, { prefix: '/api/v1' });
}
