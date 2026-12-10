import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useBff, useBffList } from '../use-bff';

/**
 * The shared list hook is where "a failure rendered as an empty list" was fixed,
 * so it is tested at the hook, for every state, rather than through one page.
 * Each case below is a shape the app has actually shown wrong at some point:
 * a 403 on a settings screen (looked empty), a 404 on the deal room (looked
 * empty), and an unreachable service (looked empty).
 */
function mockFetch(status: number, payload: unknown) {
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** A custom hook, so the hook call itself is legal (react-hooks/rules-of-hooks). */
function useRows(endpoint: string | null) {
  return useBffList<{ id: string }>(endpoint);
}

function useList(endpoint: string | null = '/bff/test/rows') {
  // The hook is handed to renderHook directly, never called inside a callback.
  return renderHook(useRows, { initialProps: endpoint });
}

describe('useBffList', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports ready with the rows it got', async () => {
    mockFetch(200, { success: true, data: [{ id: 'a' }, { id: 'b' }] });
    const { result } = useList();

    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.rows).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('reports empty only for a real empty response', async () => {
    mockFetch(200, { success: true, data: [] });
    const { result } = useList();

    await waitFor(() => expect(result.current.state).toBe('empty'));
    expect(result.current.rows).toEqual([]);
  });

  it('reports forbidden on 403, with no rows to mistake for an empty list', async () => {
    mockFetch(403, { success: false, error: { code: 'FORBIDDEN', message: 'Missing permission: settings:read' } });
    const { result } = useList();

    await waitFor(() => expect(result.current.state).toBe('forbidden'));
    expect(result.current.rows).toEqual([]);
    if (result.current.state !== 'forbidden') throw new Error('not forbidden');
    expect(result.current.message).toBe('Missing permission: settings:read');
  });

  it('reports forbidden on 401 as well', async () => {
    mockFetch(401, { success: false, error: 'Unauthorized' });
    const { result } = useList();

    await waitFor(() => expect(result.current.state).toBe('forbidden'));
  });

  it('reports error, not empty, on a 404', async () => {
    mockFetch(404, { success: false, error: 'Not found' });
    const { result } = useList();

    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.rows).toEqual([]);
  });

  it('reports error on a 500', async () => {
    mockFetch(500, { success: false, error: 'boom' });
    const { result } = useList();

    await waitFor(() => expect(result.current.state).toBe('error'));
  });

  it('reports error when the network fails outright', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      })
    );
    const { result } = useList();

    await waitFor(() => expect(result.current.state).toBe('error'));
  });

  it('does not call the backend when there is no endpoint', async () => {
    const fetchMock = mockFetch(200, { success: true, data: [] });
    const { result } = useList(null);

    await waitFor(() => expect(result.current.state).toBe('empty'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('recovers to ready when a forbidden endpoint later allows the request', async () => {
    mockFetch(403, { success: false, error: 'Forbidden' });
    const { result } = useList();
    await waitFor(() => expect(result.current.state).toBe('forbidden'));

    mockFetch(200, { success: true, data: [{ id: 'a' }] });
    await result.current.reload();

    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.rows).toEqual([{ id: 'a' }]);
  });
});

describe('useBff', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('marks a 403 as forbidden so a single-object read can say "not allowed"', async () => {
    mockFetch(403, { success: false, error: 'Forbidden' });
    const { result } = renderHook(() => useBff());

    const res = await result.current.get('/bff/test/one');

    expect(res.ok).toBe(false);
    expect(res.forbidden).toBe(true);
    expect(res.status).toBe(403);
    expect(res.data).toBeNull();
  });

  it('does not mark a 404 as forbidden', async () => {
    mockFetch(404, { success: false, error: 'Not found' });
    const { result } = renderHook(() => useBff());

    const res = await result.current.get('/bff/test/one');

    expect(res.forbidden).toBe(false);
    expect(res.status).toBe(404);
  });
});
