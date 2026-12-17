import { afterEach, expect, it, vi } from 'vitest';
import { sendMessageRequest } from './send-message';

afterEach(() => { vi.unstubAllGlobals(); });

it.each([502, 400, 200])('rejects an unsuccessful receipt even with HTTP %s', async (status) => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ success: false, error: 'Failed' }, { status }));
  vi.stubGlobal('fetch', fetch);
  await expect(sendMessageRequest('/send', {})).rejects.toThrow(status === 502 ? /unconfirmed/ : /not sent/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('never automatically retries an interrupted send', async () => {
  const fetch = vi.fn().mockRejectedValue(new Error('Timeout'));
  vi.stubGlobal('fetch', fetch);
  await expect(sendMessageRequest('/send', {})).rejects.toThrow(/unconfirmed/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('accepts an explicit receipt', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: true, data: { messageId: 'm1' } })));
  await expect(sendMessageRequest('/send', {})).resolves.toEqual({ messageId: 'm1' });
});

import { draftKey, replyTarget } from './send-message';

it('isolates drafts by owner, CRM thread and the last inbound buyer', () => {
  const target = replyTarget([{ isInbound: true, from: 'buyer@example.org', to: 'rep' }, { isInbound: false, from: 'rep', to: 'other' }]);
  expect(target).toBe('buyer@example.org');
  const drafts = new Map([[draftKey('me', 'a', target), 'original']]);
  expect(drafts.get(draftKey('me', 'b', target))).toBeUndefined();
  expect(drafts.get(draftKey('me', 'a', 'other'))).toBeUndefined();
  expect(drafts.get(draftKey('me', 'a', target))).toBe('original');
});
