import { afterEach, expect, it, vi } from 'vitest';
import { CSRF_CLIENT_COOKIE_NAME, CSRF_HEADER_NAME } from './csrf-edge';
import { withCsrf } from './csrf-fetch';

afterEach(() => { document.cookie = CSRF_CLIENT_COOKIE_NAME + '=; Max-Age=0; path=/'; });

it('uses the current token only for local API writes and respects explicit headers', async () => {
  const send = vi.fn().mockResolvedValue(Response.json({}));
  const guarded = withCsrf(send);
  document.cookie = CSRF_CLIENT_COOKIE_NAME + '=first; path=/';
  await guarded('/api/write', { method: 'POST' });
  document.cookie = CSRF_CLIENT_COOKIE_NAME + '=second; path=/';
  await guarded('/bff/crm/deals', { method: 'PATCH' });
  await guarded('/api/write', { method: 'PUT', headers: { [CSRF_HEADER_NAME]: 'override' } });
  await guarded('/api/read');
  await guarded('https://other.test/api/write', { method: 'POST' });
  await guarded('/outside', { method: 'POST' });
  expect(send.mock.calls.map(([, options]) => new Headers(options?.headers).get(CSRF_HEADER_NAME)))
    .toEqual(['first', 'second', 'override', null, null, null]);
});
