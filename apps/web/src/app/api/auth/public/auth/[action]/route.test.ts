// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST, GET } from './route';

afterEach(() => { vi.unstubAllGlobals(); });
const context = (action: string) => ({ params: Promise.resolve({ action }) });
const request = (origin = 'https://crm.test') => new NextRequest('https://crm.test/api/auth/public/auth/login', {
  method: 'POST', headers: { origin, host: 'crm.test', cookie: 'private=1' }, body: '{}',
});
it('restricts methods, host and auth actions', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  expect((await POST(request('https://foreign.test'), context('login'))).status).toBe(403);
  expect((await POST(request(), context('workspaces'))).status).toBe(404);
  expect((await GET(new NextRequest('https://crm.test'), context('login'))).status).toBe(404);
  expect(send).not.toHaveBeenCalled();
});
it('preserves a rejected sign-in without forwarding browser cookies', async () => {
  const send = vi.fn().mockResolvedValue(Response.json({ success: false }, { status: 401 }));
  vi.stubGlobal('fetch', send);
  const response = await POST(request(), context('login'));
  expect(response.status).toBe(401);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(new Headers(send.mock.calls[0][1].headers).has('cookie')).toBe(false);
});

it('passes the retry window even when a gateway sends plain text', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Slow down', {
    status: 429, headers: { 'Retry-After': '37', 'Set-Cookie': 'sensitive=1' },
  })));
  const result = await POST(request(), context('login'));
  expect(result.status).toBe(429);
  expect(result.headers.get('retry-after')).toBe('37');
  expect(result.headers.has('set-cookie')).toBe(false);
  expect(result.headers.get('cache-control')).toBe('no-store');
});
