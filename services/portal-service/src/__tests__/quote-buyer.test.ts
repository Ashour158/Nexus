import { afterEach, expect, it, vi } from 'vitest';
import { createPortalAccountService } from '../services/portal-account.service.js';

afterEach(() => vi.unstubAllGlobals());
const session = { sub: 'buyer', tid: 'tenant', acc: 'account', exp: 2147483647 };

it.each(['support', 'customer', 'partner'])('only sends the assigned buyer identity and version for %s', async portalRole => {
  const buyer = { portalRole, contactId: 'assigned', email: 'buyer@example.test' };
  const prisma = {
    portalUser: { findFirst: vi.fn().mockResolvedValue(buyer) },
    portalShare: { findMany: vi.fn().mockResolvedValue([]) },
  } as never;
  const service = createPortalAccountService(prisma, prisma);
  const quote = { accountId: 'account', contactId: 'other', version: 7 };
  const request = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ data: quote }));
  vi.stubGlobal('fetch', request);
  expect(await service.acceptQuote(session, 'q')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  expect(request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  quote.contactId = 'assigned';
  const result = await service.acceptQuote(session, 'q');
  if (portalRole === 'support') {
    expect(result).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(request).not.toHaveBeenCalled();
    return;
  }
  expect(result.ok).toBe(true);
  const post = request.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(post).toHaveLength(1);
  expect(JSON.parse(String(post[0]?.[1]?.body))).toEqual({
    ...quote, acceptedBy: 'portal-user:buyer', email: buyer.email,
  });
});
