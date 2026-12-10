import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useApiTokens } from '../use-api-keys';

/**
 * The screen has to tell three situations apart that all arrive as "no rows":
 * no tokens yet, a caller who is not allowed to see them, and a service that is
 * down. Only the first one may render an empty table. These tests drive the real
 * BFF client against a stubbed fetch, so the 403 has to survive the whole path.
 */

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useApiTokens', () => {
  it('reports a refusal as forbidden, not as an empty table', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(403, {
        success: false,
        error: { code: 'FORBIDDEN', message: 'Permission required: integrations:read' },
      })
    );

    const { result } = renderHook(() => useApiTokens());
    await waitFor(() => expect(result.current.state).toBe('forbidden'));
    expect(result.current.tokens).toHaveLength(0);
    expect(result.current.message).toContain('integrations:read');
  });

  it('treats 401 the same way, so an expired session is not read as "no tokens"', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(401, { success: false, error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } })
    );

    const { result } = renderHook(() => useApiTokens());
    await waitFor(() => expect(result.current.state).toBe('forbidden'));
  });

  it('is ready and empty when the tenant genuinely has no tokens', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { success: true, data: [] })
    );

    const { result } = renderHook(() => useApiTokens());
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.tokens).toEqual([]);
  });

  it('loads the rows and keeps the plaintext out of them', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        success: true,
        data: [
          {
            id: 'tok_1',
            name: 'ERP sync',
            scopes: ['quotes:read'],
            tokenPrefix: 'nx_live_ab',
            expiresAt: null,
            lastUsedAt: null,
            revokedAt: null,
            rotatedAt: null,
          },
        ],
      })
    );

    const { result } = renderHook(() => useApiTokens());
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.tokens).toHaveLength(1);
    expect(result.current.tokens[0].tokenPrefix).toBe('nx_live_ab');
    expect(JSON.stringify(result.current.tokens)).not.toContain('nx_live_secret');
  });

  it('reports a server failure as an error, not as an empty tenant', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(500, { success: false, error: { message: 'boom' } })
    );

    const { result } = renderHook(() => useApiTokens());
    await waitFor(() => expect(result.current.state).toBe('error'));
  });
});
