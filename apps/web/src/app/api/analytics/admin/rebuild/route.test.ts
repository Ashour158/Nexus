// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from './route';

const headers = { 'x-confirm-reconciliation': 'deals', authorization: 'Bearer actor', 'x-tenant-id': 'workspace' };
const run = (h: Record<string, string>) => POST(new NextRequest('http://app/api/analytics/admin/rebuild', {
  method: 'POST', headers: h, body: JSON.stringify({ tenantId: 'other' }),
}));
const counts = { open: 11, closed: 2, mismatches: 0, orphaned: 0, rebuilt: 0 };
afterEach(() => vi.unstubAllGlobals());

describe('Forecast reconciliation', () => {
  it('requires a session, workspace and explicit confirmation before forwarding', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    expect((await run({})).status).toBe(401);
    expect((await run({ ...headers, 'x-tenant-id': '' })).status).toBe(400);
    expect((await run({ ...headers, 'x-confirm-reconciliation': '' })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('ignores body overrides and only returns verified counts', async () => {
    const upstream = vi.fn().mockResolvedValue(Response.json({ success: true, data: { ...counts, private: 'redact' } }));
    vi.stubGlobal('fetch', upstream);
    const response = await run(headers);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: counts });
    expect(upstream.mock.calls[0][1].headers).toEqual({ authorization: 'Bearer actor', 'x-tenant-id': 'workspace' });
    expect(upstream.mock.calls[0][1].body).toBeUndefined();
  });

  it.each([401, 403, 503])('does not hide or leak an upstream failure %s', async status => {
    vi.stubGlobal('fetch', async () => Response.json({ error: 'private' }, { status }));
    const response = await run(headers);
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain('private');
  });

  it.each([{ mismatches: 2 }, { orphaned: 1 }])('flags inconsistent projections', async diff => {
    vi.stubGlobal('fetch', async () => Response.json({ success: true, data: { ...counts, ...diff } }));
    expect((await run(headers)).status).toBe(409);
  });

  it('rejects missing or invalid counts', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ success: true, data: { ...counts, open: null } }));
    expect((await run(headers)).status).toBe(502);
  });
});
