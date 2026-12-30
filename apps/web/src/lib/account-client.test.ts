import { expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '@/test/msw/server';
import { setupMsw } from '@/test/msw/setup-msw';
import { apiClients } from './api-client';

const writer = vi.hoisted(() => ({ userId: 'seller', tenantId: 'north' }));
vi.mock('@/stores/auth.store', () => ({ useAuthStore: { getState: () => writer } }));
vi.mock('@/lib/toast', () => ({ notify: { error: vi.fn() } }));
setupMsw();

it.each([401, 429])('keeps HTTP %i account edits single-attempt', async status => {
  let writes = 0;
  let refreshes = 0;
  server.use(
    http.patch('http://localhost:3001/api/v1/accounts/ac123', () => {
      writes++;
      return HttpResponse.json({ success: false, error: { message: 'Rejected' } }, { status });
    }),
    http.post('*/api/auth/session/refresh', () => {
      refreshes++;
      return HttpResponse.json({ success: true });
    }),
  );
  await expect(apiClients.accounts.update('ac123', { industry: null }, 'revision', writer)).rejects.toBeDefined();
  expect(writes).toBe(1);
  expect(refreshes).toBe(0);
});

it('stops queued account edits from a previous session before dispatch', async () => {
  let writes = 0;
  server.use(http.patch('http://localhost:3001/api/v1/accounts/ac123', () => {
    writes++;
    return HttpResponse.json({ success: true });
  }));
  await expect(apiClients.accounts.update('ac123', { industry: null }, 'revision',
    { ...writer, userId: 'other' })).rejects.toThrow('Session changed');
  expect(writes).toBe(0);
});
