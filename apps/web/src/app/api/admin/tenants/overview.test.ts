// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { GET } from './route';
import { GET as detail } from './[id]/route';
import { requireAdmin } from '@/lib/admin-auth';

vi.mock('@/lib/admin-auth', () => ({ requireAdmin: vi.fn(async () => ({ tenantId: 'a' })) }));
const req = new NextRequest('http://localhost/api/admin/tenants', { headers: { authorization: 'Bearer test' } });
afterEach(() => vi.unstubAllGlobals());

it('reads only the current workspace and omits settings', async () => {
  const fetcher = vi.fn(async () => Response.json({ data: { id: 'a', name: 'Demo', settings: { private: true } } }));
  vi.stubGlobal('fetch', fetcher);
  const response = await GET(req);
  expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/tenants\/me$/), expect.objectContaining({ cache: 'no-store' }));
  expect(await response.json()).toEqual({ data: [{ id: 'a', name: 'Demo' }] });
  expect(await (await detail(req, { params: Promise.resolve({ id: 'a' }) })).json()).toEqual({ data: { id: 'a', name: 'Demo' } });
});
it('rejects foreign workspaces and non-admins before fetching', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  expect((await detail(req, { params: Promise.resolve({ id: 'b' }) })).status).toBe(404);
  vi.mocked(requireAdmin).mockRejectedValueOnce({ status: 403 });
  expect((await GET(req)).status).toBe(403);
  expect(fetcher).not.toHaveBeenCalled();
});
it('does not mask upstream failures or tenant mismatches with an empty list', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ data: { id: 'b', name: 'Other' } }))
    .mockResolvedValueOnce(new Response(null, { status: 503 })));
  expect((await GET(req)).status).toBe(502);
  expect((await GET(req)).status).toBe(502);
});
