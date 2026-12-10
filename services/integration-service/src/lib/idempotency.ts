/**
 * Idempotency for external writes.
 *
 * An integration that POSTs a quote and gets a timeout will retry. Without a
 * dedupe key the customer gets two quotes and finance gets two numbers. The
 * external API therefore honours `Idempotency-Key` (or `X-Idempotency-Key`) on
 * every write and replays the stored response for a repeat of the same key.
 *
 * This store is in-process and bounded: it makes a retry within the same pod safe
 * and cheap. Cross-replica dedupe belongs in the finance service's own
 * idempotency columns, which the internal create endpoints already receive the
 * key for. Nothing here is a correctness claim beyond "the retry storm does not
 * duplicate writes".
 */

export interface IdempotentResponse {
  status: number;
  body: unknown;
  createdAt: number;
}

export interface IdempotencyStore {
  get(scope: string, key: string, now?: number): IdempotentResponse | null;
  put(scope: string, key: string, response: { status: number; body: unknown }, now?: number): void;
  size(): number;
  clear(): void;
}

export function createIdempotencyStore(
  opts: { ttlMs?: number; maxEntries?: number } = {}
): IdempotencyStore {
  const ttlMs = opts.ttlMs ?? 24 * 60 * 60 * 1000;
  const maxEntries = opts.maxEntries ?? 5000;
  const entries = new Map<string, IdempotentResponse>();

  const composite = (scope: string, key: string) => scope + '\u0000' + key;

  return {
    get(scope, key, now = Date.now()) {
      const entry = entries.get(composite(scope, key));
      if (!entry) return null;
      if (now - entry.createdAt > ttlMs) {
        entries.delete(composite(scope, key));
        return null;
      }
      return entry;
    },

    put(scope, key, response, now = Date.now()) {
      if (entries.size >= maxEntries) {
        // Drop the oldest entry — a bounded cache, never an unbounded leak.
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entries.set(composite(scope, key), { ...response, createdAt: now });
    },

    size() {
      return entries.size;
    },

    clear() {
      entries.clear();
    },
  };
}

/** Reads the caller's idempotency key, or `undefined` when they sent none. */
export function idempotencyKeyFrom(headers: Record<string, string | string[] | undefined>): string | undefined {
  const raw = headers['idempotency-key'] ?? headers['x-idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) return undefined;
  return trimmed;
}
