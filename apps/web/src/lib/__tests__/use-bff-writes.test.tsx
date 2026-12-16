import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useBff, writeOutcome } from '../use-bff';

/**
 * The write half of the same defect: a refused mutation must not be
 * indistinguishable from a successful one. These are hook-level, so they hold
 * for every settings screen that goes through the shared client.
 */
function mockFetch(status: number, payload: unknown) {
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('useBff mutations', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports a refused POST as not ok and forbidden', async () => {
    mockFetch(403, { success: false, error: { message: 'Missing permission: settings:update' } });
    const { result } = renderHook(() => useBff());

    const res = await result.current.post('/bff/test/thing', { a: 1 });

    expect(res.ok).toBe(false);
    expect(res.forbidden).toBe(true);
    expect(res.data).toBeNull();
    expect(writeOutcome(res)).toEqual({
      outcome: 'refused',
      message: 'Missing permission: settings:update',
    });
  });

  it('reports a refused PATCH and DELETE as not ok', async () => {
    mockFetch(403, { success: false, error: 'Forbidden' });
    const { result } = renderHook(() => useBff());

    const patched = await result.current.patch('/bff/test/thing/1', { a: 2 });
    const deleted = await result.current.del('/bff/test/thing/1');

    expect(patched.ok).toBe(false);
    expect(deleted.ok).toBe(false);
    expect(writeOutcome(patched).outcome).toBe('refused');
    expect(writeOutcome(deleted).outcome).toBe('refused');
  });

  it('reports a 500 write as failed, not refused', async () => {
    mockFetch(500, { success: false, error: 'boom' });
    const { result } = renderHook(() => useBff());

    const res = await result.current.post('/bff/test/thing', {});

    expect(res.ok).toBe(false);
    expect(writeOutcome(res)).toEqual({ outcome: 'failed', message: 'boom' });
  });

  it('reports a successful write as ok with the unwrapped record', async () => {
    mockFetch(201, { success: true, data: { id: 'new-1' } });
    const { result } = renderHook(() => useBff());

    const res = await result.current.post<{ id: string }>('/bff/test/thing', {});

    expect(res.ok).toBe(true);
    expect(res.forbidden).toBe(false);
    expect(res.data).toEqual({ id: 'new-1' });
    expect(writeOutcome(res).outcome).toBe('ok');
  });
});
