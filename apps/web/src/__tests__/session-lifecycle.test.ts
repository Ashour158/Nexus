import { afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';
import { DELETE } from '../app/api/auth/session/route';

afterEach(() => vi.unstubAllGlobals());

it('joins explicit refresh and simultaneous backend requests in one rotation', async () => {
  const exchange = vi.fn(async () => Response.json({data:{accessToken:'access', refreshToken:'replacement'}}));
  vi.stubGlobal('fetch',exchange);
  const headers = {cookie:'nexus_refresh=idle-session'};
  const [api, explicit] = await Promise.all([
    middleware(new NextRequest('https://crm.example/bff/crm/deals',{headers})),
    middleware(new NextRequest('https://crm.example/api/auth/session/refresh',{method:'POST',headers})),
  ]);
  expect(exchange).toHaveBeenCalledOnce();
  expect(api.status).toBe(307);
  expect(explicit.status).toBe(200);
  for (const response of [api, explicit]) {
    expect(response.cookies.get('nexus_refresh')?.value).toBe('replacement');
    expect(response.cookies.get('nexus_token')?.value).toBe('access');
  }
});

it('sends the refresh credential for revocation and clears cookies even during an outage', async () => {
  const revoke = vi.fn().mockResolvedValueOnce(Response.json({success:true})).mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch',revoke);
  const logout = () => DELETE(new NextRequest('https://crm.example/api/auth/session', {
    method:'DELETE', headers:{cookie:'nexus_token=access; nexus_refresh=browser'},
  }));
  expect((await logout()).status).toBe(200);
  expect(revoke).toHaveBeenCalledWith(expect.stringContaining('/auth/revoke'), expect.objectContaining({
    method:'POST', body:JSON.stringify({refreshToken:'browser'}),
  }));
  const offline = await logout();
  expect(offline.status).toBe(503);
  expect(offline.cookies.get('nexus_token')?.value).toBe('');
  expect(offline.cookies.get('nexus_refresh')?.value).toBe('');
});

it('does not replace a public integration credential with the signed-in browser credential', async () => {
  const response = await middleware(new NextRequest('https://crm.example/api/v1/ext/v1/products',{
    headers:{cookie:'nexus_token=browser',authorization:'Bearer integration'},
  }));
  expect(response.headers.get('x-middleware-request-authorization')).toBe('Bearer integration');
  expect(response.headers.get('x-middleware-request-cookie')).toBeNull();
});
