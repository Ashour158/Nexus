import { afterEach, expect, it, vi } from 'vitest';
import { eligibleLeadOwner } from './lead-assignee.js';
afterEach(() => { vi.unstubAllGlobals(); });
it('verifies the exact active teammate with the signed-in identity and fails closed', async () => {
  const get = vi.fn();
  vi.stubGlobal('fetch',get);
  expect(await eligibleLeadOwner('self','self')).toBe(true);
  expect(get).not.toHaveBeenCalled();
  for (const [id,isActive,ok] of [['other',true,false],['rep',false,false],['rep',true,true]] as const) {
    get.mockResolvedValueOnce(Response.json({success:true,data:{data:[{id,isActive}]}}));
    expect(await eligibleLeadOwner('rep','self','Bearer token')).toBe(ok);
  }
  expect(get.mock.calls[0]![0].searchParams.get('userId')).toBe('rep');
  expect(get.mock.calls[0]![1].headers.authorization).toBe('Bearer token');
  get.mockRejectedValueOnce(new Error('offline'));
  expect(await eligibleLeadOwner('rep','self','Bearer token')).toBe(false);
});
