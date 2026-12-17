// @vitest-environment node
import { afterEach, it, vi, expect } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from './route';

afterEach(() => vi.unstubAllGlobals());
const page = (action?: object) => new NextRequest('https://example.test/api/operations', {
  headers: { authorization: 'Bearer test' },
  ...(action ? { method: 'POST', body: JSON.stringify(action) } : {}),
});

it('shows an unavailable source without inventing a clean bill of health', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/import/jobs')) throw new Error('data down');
    if (url.includes('/operations/history')) return Response.json({ data: [{ resourceId: 'erp/1', action: 'CLAIM', userId: 'ops' }] });
    if (url.includes('/sync/erp')) return Response.json({ data: [{ id: '1', status: 'FAILED', sourceKey: 'invoice', updatedAt: '2026-12-17' }] });
    return Response.json({ data: [] });
  }));
  const result = await (await GET(page())).json();
  expect(result.unavailable).toEqual(['import']);
  expect(result.rows[0]).toMatchObject({ source: 'erp', retry: true, owner: 'ops' });
});

it('refuses to retry an unknown delivery outcome and records a claim only against visible work', async () => {
  const fetcher = vi.fn(async (url: string) => Response.json({ data: url.includes('/outbox') ? [
    { id: 'mail1', entityType: 'CAMPAIGN_MEMBER', createdAt: '2026-12-16', status: 'FAILED' },
  ] : [] }));
  vi.stubGlobal('fetch', fetcher);
  const row = { source: 'mail', record: 'mail1' };
  expect((await POST(page({ ...row, action: 'RETRY_REQUESTED' }))).status).toBe(409);
  expect((await POST(page({ ...row, record: 'foreign', action: 'CLAIM' }))).status).toBe(409);
  expect((await POST(page({ ...row, action: 'CLAIM' }))).status).toBe(200);
  expect(fetcher).toHaveBeenLastCalledWith(expect.stringContaining('/operations/history'), expect.objectContaining({ method: 'POST' }));
});
