// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { PATCH } from './route';

const state = vi.hoisted(() => ({
  preview: false,
  account: { id: 'acct', name: 'Existing', updatedAt: '2026-12-22T09:00:00.000Z' },
}));
vi.mock('@/lib/server/dev-preview-data', () => ({
  get DEV_PREVIEW_ENABLED() { return state.preview; },
  getDevPreviewState: () => ({ accounts: [state.account] }),
  apiError: (message: string, code: string) => ({ message, code }),
}));
afterEach(() => { vi.restoreAllMocks(); state.preview = false; });

function edit(revision: string) {
  return PATCH(new NextRequest('http://localhost/api/accounts/acct', {
    method: 'PATCH', headers: { authorization: 'Bearer test', 'If-Match': revision },
    body: JSON.stringify({ name: 'Updated' }),
  }), { params: Promise.resolve({ id: 'acct' }) });
}

it.each([412, 202])('preserves the revision and upstream status %i without retrying', async (status) => {
  const body = status === 412 ? { code: 'STALE_RECORD' } : { requiresReview: true };
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body, { status }));
  const version = JSON.stringify(state.account.updatedAt);
  const response = await edit(version);
  expect(send).toHaveBeenCalledTimes(1);
  expect(new Headers(send.mock.calls[0]?.[1]?.headers).get('if-match')).toBe(version);
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual(body);
});

it('rejects a stale preview save before changing data or history', async () => {
  state.preview = true;
  const before = structuredClone(state.account);
  expect((await edit('"stale"')).status).toBe(412);
  expect(state.account).toEqual(before);
});
