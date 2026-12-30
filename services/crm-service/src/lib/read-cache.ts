/**
 * RR-H13 — Redis cache-aside for the hot CRM read paths.
 *
 * The shared `@nexus/cache` layer was wired into the repo but had ZERO
 * production call sites in crm-service: every leads/contacts/accounts/deals
 * list and dashboard aggregate hit Postgres directly. This helper wraps those
 * clearly-safe reads with a short-TTL cache-aside.
 *
 * ─── Leak prevention ─────────────────────────────────────────────────────────
 * Every key is built from a fully-qualifying signature so a cached result can
 * NEVER be served to the wrong tenant or the wrong user:
 *   crm:list:<entity>:<tenantId>:<generation>:<hash(scope)>
 * where `scope` includes the tenantId, the full filter + pagination signature,
 * AND the caller's ownership scope + roles (both drive which rows are visible
 * and which fields are masked). Two callers only share a cache entry when all of
 * those match, so RBAC-scoped / field-masked results are never cross-served.
 *
 * ─── Invalidation ────────────────────────────────────────────────────────────
 * Rotate one tenant/entity generation per mutation. In-flight fills can only
 * populate an old generation. List entries expire without scanning Redis.
 *
 * ─── Safety ──────────────────────────────────────────────────────────────────
 * The cache is strictly best-effort. If `@nexus/cache` is unavailable (e.g.
 * mocked out in tests, Redis down) the factory runs directly — the read path
 * behaves exactly as before caching was added.
 */

import { createHash, randomUUID } from 'node:crypto';
import { getSharedCache } from '@nexus/cache';

/** Cached entities. Also the invalidation key-prefix segment. */
export type CachedEntity = 'deal' | 'account' | 'contact' | 'lead' | 'data-quality';

/** Short TTL — long enough to absorb bursts, short enough to bound staleness. */
const DEFAULT_TTL_MS = 45_000;

const GENERATION_TTL_MS = 5 * 60_000;

function generationKey(entity: CachedEntity, tenantId: string): string {
  return `crm:list-generation:${entity}:${tenantId}`;
}

function cacheAvailable(): boolean {
  return Boolean(process.env.REDIS_URL?.trim()) && typeof getSharedCache === 'function';
}

/**
 * Cache-aside a tenant-scoped read. `scope` MUST fully determine the result set
 * (filters, pagination, ownership scope, roles) — it is folded into the key so
 * results never leak across tenants or users. Falls straight through to
 * `factory` when the cache layer is unavailable.
 */
export async function cachedListRead<T>(
  entity: CachedEntity,
  tenantId: string,
  scope: unknown,
  factory: () => Promise<T>,
  ttlMs: number = DEFAULT_TTL_MS
): Promise<T> {
  if (!cacheAvailable()) return factory();
  let key: string;
  try {
    const cache = getSharedCache();
    const pointer = generationKey(entity, tenantId);
    let generation = await cache.get<string>(pointer);
    if (!generation) {
      // Never reuse an initial generation, even after eviction. Concurrent
      // cold reads can cause an extra miss but cannot resurrect an old list.
      generation = randomUUID();
      await cache.set(pointer, generation, GENERATION_TTL_MS);
    }
    const signature = createHash('sha256').update(JSON.stringify([tenantId, scope])).digest('hex');
    key = `crm:list:${entity}:${tenantId}:${generation}:${signature}`;
    const hit = await cache.get<T>(key);
    if (hit !== null && hit !== undefined) return hit;
  } catch {
    return factory();
  }
  // A failed cache fill must not execute a database read a second time.
  const value = await factory();
  try {
    await getSharedCache().set(key, value, ttlMs);
  } catch {
    // Redis is optional.
  }
  return value;
}

/**
 * Invalidate every cached list for `entity` within `tenantId`. Best-effort and
 * fire-and-forget-safe: swallows errors so a cache blip never fails a write.
 */
export async function invalidateListCache(entity: CachedEntity, tenantId: string): Promise<void> {
  if (!cacheAvailable() || !tenantId) return;
  try {
    await getSharedCache().set(generationKey(entity, tenantId), randomUUID(), GENERATION_TTL_MS);
  } catch {
    // ignore — stale entries expire on their own via the short TTL
  }
}

/** Maps a Prisma model name to its cached entity, or null if not cached. */
export function cachedEntityForModel(model: string): CachedEntity | null {
  switch (model) {
    case 'Deal':
      return 'deal';
    case 'Account':
      return 'account';
    case 'Contact':
      return 'contact';
    case 'Lead':
      return 'lead';
    default:
      return null;
  }
}
