import { afterEach, expect, it, vi } from 'vitest';
import { verifyDeskQuote } from '../service-estimates.js';

const source = { caseId: 'case', deskTenantId: 'tenant', pairId: 'pair', epoch: 1, contactId: 'buyer' };
const quote = { contactId: 'buyer', dealId: 'deal', accountId: 'account' };
afterEach(() => vi.unstubAllGlobals());

it('requires caller-visible CRM anchors in addition to an active Desk case', async () => {
  const customer = { accountId: 'account' };
  const deal = { accountId: 'account', status: 'OPEN' };
  const peer = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer reviewer');
    const data = url.endsWith('/deals/deal') ? { id: 'deal', ...deal } :
      url.endsWith('/contacts/buyer') ? { id: 'buyer', ...customer } :
        { ...source, coverage: {state: 'NONE',revision:'a'.repeat(64)}, accountId: 'account', number: 'D-1', updatedAt: new Date().toISOString(), status: 'OPEN' };
    return Response.json({ success: true, data });
  });
  vi.stubGlobal('fetch', peer);
  await verifyDeskQuote(source, quote, 'Bearer reviewer');
  expect(peer).toHaveBeenCalledTimes(3);
  deal.status = 'LOST';
  await expect(verifyDeskQuote(source, quote, 'Bearer reviewer')).rejects.toThrow(/open deal/);
  deal.status = 'OPEN';
  customer.accountId = 'another';
  await expect(verifyDeskQuote(source, quote, 'Bearer reviewer')).rejects.toThrow(/active buyer/);
  await expect(verifyDeskQuote(source, { ...quote, contactId: 'wrong' }, 'Bearer reviewer')).rejects.toThrow(/confirmed buyer/);
  peer.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(verifyDeskQuote(source, quote, 'Bearer reviewer')).rejects.toMatchObject({ statusCode: 503 });
});
