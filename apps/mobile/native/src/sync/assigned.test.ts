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

it.each(['contact', 'account', 'deal'] as const)('refreshes assigned %s across pages', async kind => {
  const records = Array.from({ length: 101 }, (_, i) => ({ id: String(i), ownerId: 'rep', status: 'OPEN' }));
  const get = async (path: string) => path.endsWith('pipelines') ? { data: [] } :
    { success: true, data: { total: 101, data: path.includes('page=2') ? records.slice(100) : records.slice(0, 100) } };
  const rows = await loadAssigned({ get } as unknown as ApiClient, { tenantId: 'a', userId: 'rep' }, kind);
  expect(rows).toHaveLength(101);
  expect(rows[100].id).toBe('100');
});
