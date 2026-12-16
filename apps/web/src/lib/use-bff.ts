'use client';

import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { useAuthStore } from '@/stores/auth.store';

/**
 * Same-origin BFF client for Setup pages.
 *
 * The browser calls `/bff/<domain>/*`, which Next rewrites to the internal
 * service (see next.config.mjs). `/bff/*` is a PUBLIC middleware path, so the
 * server-side token-attach used for `/api/*` does NOT run here — every call
 * must carry the Bearer token from the in-memory auth store (mirrors
 * SetupResourceList's fetch convention).
 *
 * Every method resolves (never throws) so pages can render a graceful
 * empty/error state when a backend is unreachable (404 / network).
 */

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface BffResult<T = unknown> {
  ok: boolean;
  status: number;
  /** Normalized payload: unwraps `{ data }` and `{ data: { data } }`. */
  data: T | null;
  /** Raw parsed JSON envelope (for endpoints with a non-standard shape). */
  raw: unknown;
  /** True on 401/403, so a single-object read can say "not allowed" rather than "missing". */
  forbidden: boolean;
  error?: string;
}

function unwrap(json: unknown): unknown {
  if (json && typeof json === 'object' && 'data' in json) {
    const inner = (json as { data: unknown }).data;
    if (inner && typeof inner === 'object' && 'data' in (inner as object)) {
      return (inner as { data: unknown }).data;
    }
    return inner;
  }
  return json;
}

function messageFrom(json: unknown, status: number): string {
  if (json && typeof json === 'object') {
    const err = (json as { error?: unknown }).error;
    if (typeof err === 'string') return err;
    if (err && typeof err === 'object' && 'message' in err) {
      return String((err as { message: unknown }).message);
    }
  }
  return `Request failed (${status})`;
}

export function useBff() {
  const token = useAuthStore((s) => s.accessToken);

  const request = useCallback(
    async <T = unknown>(method: HttpMethod, path: string, body?: unknown): Promise<BffResult<T>> => {
      try {
        const res = await fetch(path, {
          method,
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        let json: unknown = null;
        try {
          json = await res.json();
        } catch {
          json = null;
        }
        return {
          ok: res.ok,
          status: res.status,
          data: res.ok ? (unwrap(json) as T) : null,
          raw: json,
          forbidden: res.status === 401 || res.status === 403,
          error: res.ok ? undefined : messageFrom(json, res.status),
        };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          data: null,
          raw: null,
          forbidden: false,
          error: err instanceof Error ? err.message : 'Network error',
        };
      }
    },
    [token]
  );

  // Memoize on `request` (stable per token) so consumer effects that depend on
  // these methods don't re-run every render.
  return useMemo(
    () => ({
      request,
      get: <T = unknown>(path: string) => request<T>('GET', path),
      post: <T = unknown>(path: string, body?: unknown) => request<T>('POST', path, body),
      patch: <T = unknown>(path: string, body?: unknown) => request<T>('PATCH', path, body),
      put: <T = unknown>(path: string, body?: unknown) => request<T>('PUT', path, body),
      del: <T = unknown>(path: string, body?: unknown) => request<T>('DELETE', path, body),
    }),
    [request]
  );
}

/**
 * What a list load actually is.
 *
 * Five states, and they are not interchangeable: a 403 is not an empty list, a
 * 404 is not an empty list, and a service that never answered is not an empty
 * list either. Three separate bugs in this app came from collapsing them, so the
 * hook reports which one happened and the shared table card renders each one
 * differently.
 */
/**
 * How a write ended.
 *
 * Reads were the first half of the problem: a 403 that rendered as an empty
 * table. Writes are the second: a refused save that cleared the form and looked
 * successful. So a mutation result is classified once, here, and a caller has to
 * name the refusal instead of falling through to its happy path.
 */
export type WriteOutcome = 'ok' | 'refused' | 'failed';

export function writeOutcome<T>(res: BffResult<T>): { outcome: WriteOutcome; message: string } {
  if (res.ok) return { outcome: 'ok', message: '' };
  const message = res.error ?? (res.forbidden ? 'You do not have permission to do that.' : 'Request failed');
  return { outcome: res.forbidden ? 'refused' : 'failed', message };
}

export type ListState = 'loading' | 'ready' | 'empty' | 'forbidden' | 'error';

interface ListBase<T> {
  /** Records. Empty unless `state` is 'ready'; never a stand-in for a failure. */
  rows: T[];
  reload: () => Promise<void>;
  setRows: Dispatch<SetStateAction<T[]>>;
}

/**
 * A discriminated union: `message` only exists on the two failure states, so a
 * caller that wants to show why it failed has to narrow on `state` first. There
 * is deliberately no way to read a failure as `rows.length === 0`.
 */
export type BffListResult<T> =
  | (ListBase<T> & { state: 'loading'; message?: undefined })
  | (ListBase<T> & { state: 'ready'; message?: undefined })
  | (ListBase<T> & { state: 'empty'; message?: undefined })
  | (ListBase<T> & { state: 'forbidden'; message: string })
  | (ListBase<T> & { state: 'error'; message: string });

/**
 * Load an array from a `{ success, data }` (or paginated `{ data: { data } }`)
 * BFF endpoint. Never throws; every outcome lands in a named state.
 *
 *  200 + rows -> 'ready'      200 + [] -> 'empty'     401/403 -> 'forbidden'
 *  any other non-2xx -> 'error'      network failure -> 'error'
 */
export function useBffList<T = Record<string, unknown>>(endpoint: string | null): BffListResult<T> {
  const { get } = useBff();
  const [rows, setRows] = useState<T[]>([]);
  const [state, setState] = useState<{ state: ListState; message?: string }>({ state: 'loading' });

  const reload = useCallback(async () => {
    if (!endpoint) {
      setRows([]);
      setState({ state: 'empty' });
      return;
    }
    setState({ state: 'loading' });
    const res = await get<T[]>(endpoint);
    if (res.status === 0) {
      setRows([]);
      setState({ state: 'error', message: res.error ?? 'Network error' });
      return;
    }
    if (res.status === 401 || res.status === 403) {
      setRows([]);
      setState({
        state: 'forbidden',
        message: res.error ?? 'You do not have permission to view this.',
      });
      return;
    }
    if (!res.ok) {
      setRows([]);
      setState({ state: 'error', message: res.error ?? `Request failed (${res.status})` });
      return;
    }
    const next = Array.isArray(res.data) ? res.data : [];
    setRows(next);
    setState({ state: next.length === 0 ? 'empty' : 'ready' });
  }, [endpoint, get]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The spread is what makes the union above honest: the object is assembled from
  // the state the hook actually reached, so `message` is present exactly when the
  // state carries one.
  return { ...state, rows, reload, setRows } as BffListResult<T>;
}
