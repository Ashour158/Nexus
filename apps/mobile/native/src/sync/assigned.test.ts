import { expect, it, vi } from 'vitest';
import type { ApiClient } from '../api';
import { loadAssigned } from './assigned';

it('requests only assigned open deals and filters foreign owners, closed deals and unavailable stages', async () => {
  const scope = { tenantId: 'a', userId: 'seller' };
  const deal = { id: 'x', tenantId: 'a', ownerId: 'seller', status: 'OPEN', pipelineId: 'p', name: 'Terms' };
  const get = vi.fn().mockResolvedValueOnce({ success: true, data: { data: [
    deal, { ...deal, ownerId: 'other' }, { ...deal, tenantId: 'b' }, { ...deal, status: 'WON' },
  ] } }).mockResolvedValueOnce({ data: [{ id: 'p', stages: [{ id: 's', name: 'Review' }, { id: 'w', name: 'Won', isWon: true }] }] });
  const rows = await loadAssigned({ get } as unknown as ApiClient, scope, 'deal');
  expect(get.mock.calls[0][0]).toBe('/api/v1/deals?limit=100&ownerId=seller&status=OPEN');
  expect(rows).toHaveLength(1);
  expect(rows[0].stages).toEqual([{ id: 's', name: 'Review' }]);
});
