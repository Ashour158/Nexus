import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { DELETE, GET } from './route';

afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  [200, { connected: false }, 200],
  [200, { connected: true }, 200],
  [200, {}, 502],
  [403, {}, 403],
  [503, {}, 503],
] as const)('keeps mailbox status %i %j distinct', async (status, body, expected) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status })));
  const res = await GET(new NextRequest('https://example.test/api/email/connection', {
    headers: { 'x-user-id': 'rep', authorization: 'Bearer fixture' },
  }));
  expect(res.status).toBe(expected);
  expect((await res.json()).connected).toBe('connected' in body ? body.connected : undefined);
});

it('reads and disconnects the calendar separately from mail', async () => {
  const mock = vi.fn().mockImplementation(() => Response.json({ connected: true }));
  vi.stubGlobal('fetch', mock);
  for (const handler of [GET, DELETE]) {
    const response = await handler(new NextRequest('https://example.test/api/email/connection?calendar=1', {
      headers: { 'x-user-id': 'rep', authorization: 'Bearer fixture' },
    }));
    expect(response.status).toBe(200);
    expect(mock).toHaveBeenLastCalledWith(expect.stringMatching(/\/calendar\/connection\/rep$/), expect.anything());
  }
});
