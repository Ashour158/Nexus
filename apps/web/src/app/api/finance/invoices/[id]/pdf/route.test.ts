import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { GET } from './route';

const context = { params: Promise.resolve({ id: 'invoice-9' }) };
const request = (auth = true) => new NextRequest('http://localhost/api/finance/invoices/invoice-9/pdf', {
  headers: auth ? { authorization: 'Bearer test' } : {},
});
afterEach(() => { vi.unstubAllGlobals(); });

it('requires authentication and rejects a non-PDF upstream response', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ success: false }));
  vi.stubGlobal('fetch', fetch);
  expect((await GET(request(false), context)).status).toBe(401);
  expect(fetch).not.toHaveBeenCalled();
  expect((await GET(request(), context)).status).toBe(502);
});

it('requests a private PDF from the authenticated Finance invoice route', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('%PDF', { headers: { 'content-type': 'application/pdf' } }));
  vi.stubGlobal('fetch', fetch);
  const response = await GET(request(), context);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/v1\/invoices\/invoice-9\/pdf$/), {
    cache: 'no-store', headers: { authorization: 'Bearer test' },
  });
});
