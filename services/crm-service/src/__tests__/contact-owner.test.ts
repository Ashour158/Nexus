import { expect, it, vi } from 'vitest';
import type { JwtPayload } from '@nexus/shared-types';
import { verifyContactOwner } from '../lib/contact-owner.js';

const get = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/service-utils')>(),
  createHttpClient: () => ({ get }),
}));

const caller = { tenantId: 'pilot', sub: 'manager' } as JwtPayload;
const owner = { id: 'legacy_rep-1', isActive: true, tenantId: 'pilot' };

it('accepts an eligible imported owner returned by the scoped contact directory', async () => {
  get.mockResolvedValueOnce({ success: true, data: { data: [owner] } });
  await verifyContactOwner(caller, 'Bearer fixture', owner.id);
  expect(get).toHaveBeenCalledWith('/api/v1/me/directory?forContact=true&limit=1&userId=legacy_rep-1',
    { authorization: 'Bearer fixture' });
});

it.each([{ ...owner, tenantId: 'other' }, { ...owner, isActive: false }, { ...owner, id: 'other' }])(
  'refuses an ineligible directory match', async row => {
    get.mockResolvedValueOnce({ success: true, data: { data: [row] } });
    await expect(verifyContactOwner(caller, 'Bearer fixture', owner.id)).rejects.toThrow(/active contact owner/);
  });

it('fails closed for missing credentials and unavailable directory', async () => {
  await expect(verifyContactOwner(caller, undefined, owner.id)).rejects.toThrow(/active contact owner/);
  get.mockRejectedValueOnce(new Error('offline'));
  await expect(verifyContactOwner(caller, 'Bearer fixture', owner.id)).rejects.toThrow(/active contact owner/);
});
