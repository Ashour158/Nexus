import { describe, expect, it, vi } from 'vitest';
import type { JwtPayload } from '@nexus/shared-types';
import { buildReadAccessContext } from './access-context.js';

const get = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/service-utils')>(),
  createHttpClient: () => ({ get }),
}));

const manager = { sub: 'lead', tenantId: 'tenant', roles: ['SALES_MANAGER'],
  permissions: ['deals:read:team'] } as JwtPayload;

describe('deal reporting hierarchy', () => {
  it('rejects incomplete team totals and recovers on the next request', async () => {
    for (const status of [429, 500]) {
      get.mockRejectedValueOnce(new Error('HTTP ' + status));
      await expect(buildReadAccessContext(manager, 'deal')).rejects.toMatchObject({ statusCode: 503 });
    }
    get.mockResolvedValueOnce({ success: true, data: [{ id: 'rep' }] });
    const scope = await buildReadAccessContext(manager, 'deal');
    expect(scope.teamIds).toEqual(new Set(['lead', 'rep']));
    expect(scope.ownershipWhere).toEqual({ ownerId: { in: ['lead', 'rep'] } });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('distinguishes confirmed empty teams from invalid responses', async () => {
    for (const response of [null, {}, { success: false, data: [] }, { data: [{ id: 'rep' }, {}] }]) {
      get.mockResolvedValueOnce(response);
      await expect(buildReadAccessContext(manager, 'deal')).rejects.toMatchObject({ statusCode: 503 });
    }
    get.mockResolvedValueOnce({ success: true, data: [] });
    expect((await buildReadAccessContext(manager, 'deal')).teamIds).toEqual(new Set(['lead']));
  });
});
