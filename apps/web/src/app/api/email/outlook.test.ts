// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { GET as init } from './oauth/outlook/init/route';
import { GET as callback } from './oauth/outlook/callback/route';
import { GET as connection } from './connection/route';
import { GET as inbox } from './inbox/route';
import { GET as thread } from './threads/[id]/route';
import { POST as send } from './send/route';
import { POST as sync } from './sync/route';

afterEach(() => { vi.unstubAllGlobals(); });

const headers = { authorization: 'Bearer session', 'x-user-id': 'seller' };
const base = 'https://crm.test/api/email/';

it('forwards the middleware session on both OAuth legs and keeps the verifier in an HttpOnly cookie', async () => {
  const url = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ url, verifier: 'private' }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetcher);
  const start = await init(new NextRequest(base + 'oauth/outlook/init', { headers }));
  expect(start.headers.get('location')).toBe(url);
  expect(start.headers.get('set-cookie')).toContain('HttpOnly');
  const redirect = base + 'oauth/outlook/callback?code=one&state=two';
  const refused = await callback(new NextRequest(redirect, { headers }));
  expect(refused.headers.get('location')).toContain('outlook=failed');
  const done = await callback(new NextRequest(redirect, { headers: { ...headers, cookie: 'nexus_outlook=private' } }));
  expect(done.headers.get('location')).toBe('https://crm.test/inbox');
  expect(fetcher).toHaveBeenCalledTimes(2);
  for (const [, options] of fetcher.mock.calls) expect(options.headers.authorization).toBe(headers.authorization);
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ code: 'one', state: 'two', verifier: 'private' });
});

it('forwards authenticated mailbox reads, sync and send without dropping the session', async () => {
  const fetcher = vi.fn().mockImplementation(async () => Response.json({ success: true }));
  vi.stubGlobal('fetch', fetcher);
  const request = new NextRequest(base, { headers });
  await connection(request);
  await inbox(request);
  await thread(request, { params: Promise.resolve({ id: 'msg' }) });
  await sync(request);
  await send(new NextRequest(base + 'send', { headers, method: 'POST', body: '{}' }));
  expect(fetcher).toHaveBeenCalledTimes(5);
  for (const [url, options] of fetcher.mock.calls) {
    expect(options.headers.authorization).toBe(headers.authorization);
    expect(url).toContain('/seller');
  }
});
