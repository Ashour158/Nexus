import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '@/test/msw/server';
import { setupMsw } from '@/test/msw/setup-msw';
import { useAuthStore } from '@/stores/auth.store';

// Mock toast to avoid console noise
vi.mock('@/lib/toast', () => ({
  notify: { error: vi.fn() },
}));

setupMsw();

describe('apiClients', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    server.resetHandlers();
    Object.defineProperty(document, 'cookie', {
      writable: true,
      value: '',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves nested API paths when the production image supplies service roots', async () => {
    vi.stubEnv('NEXT_PUBLIC_COMMS_URL', '/bff/comms');
    vi.stubEnv('NEXT_PUBLIC_WF_URL', '/bff/workflow/');
    try {
      const { BASE_URLS } = await import('./api-client');
      expect(BASE_URLS.telephony).toBe('/bff/comms/telephony');
      expect(BASE_URLS.commandCenter).toBe('/bff/workflow/command-center');
      expect(BASE_URLS.comms).toBe('/bff/comms');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('should unwrap success envelope and return data', async () => {
    server.use(
      http.get('http://localhost:3001/api/v1/test', () =>
        HttpResponse.json({ success: true, data: { id: '1' } })
      )
    );

    const { apiClients } = await import('./api-client');
    const result = await apiClients.crm.get<{ id: string }>('/test');
    expect(result).toEqual({ id: '1' });
  });

  it('should throw and show toast on API error envelope', async () => {
    const { notify } = await import('@/lib/toast');
    server.use(
      http.get('http://localhost:3001/api/v1/test', () =>
        HttpResponse.json(
          {
            success: false,
            error: { code: 'TEST_ERROR', message: 'Something went wrong' },
          },
          { status: 400 }
        )
      )
    );

    const { apiClients } = await import('./api-client');
    await expect(apiClients.crm.get('/test')).rejects.toBeDefined();
    expect(notify.error).toHaveBeenCalled();
  });

  it.each([401, 503])('only clears a rejected session on refresh status %i', async (status) => {
    const clearSession = vi.fn();
    // Override getState to return no tokens so the 401 handler falls through to clearSession
    const originalGetState = useAuthStore.getState;
    useAuthStore.getState = () =>
      ({
        accessToken: null,
        refreshToken: null,
        clearSession,
        setAccessToken: vi.fn(),
      } as any);

    server.use(
      // This session has no valid refresh cookie. Model both calls in the sign-out flow.
      http.post('*/api/auth/session/refresh', () => new HttpResponse(null, { status })),
      http.delete('*/api/auth/session', () => new HttpResponse(null, { status: 204 })),
      http.get('http://localhost:3001/api/v1/test', () =>
        new HttpResponse(null, { status: 401 })
      )
    );

    const { apiClients } = await import('./api-client');
    await expect(apiClients.crm.get('/test')).rejects.toBeDefined();
    expect(clearSession).toHaveBeenCalledTimes(status === 401 ? 1 : 0);

    // Restore
    useAuthStore.getState = originalGetState;
  });
});
