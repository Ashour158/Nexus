import { expect, it, vi } from 'vitest';
import type { ApiClient } from '../api';
import { loadVisits } from './visits';
import { loadAssigned } from './assigned';

it('caches only the assigned active lead for a lead-only meeting', async () => {
  const scope = { tenantId: 'a', userId: 'rep' };
  const visit = { id: 'm', subject: 'Intro', type: 'MEETING', ownerId: 'rep', status: 'PLANNED',
    leadId: 'l1', startDate: new Date(60_000).toISOString() };
  const row = { id: 'l1', firstName: 'Amina', ownerId: 'rep' };
  const api = { get: async (path: string) => ({ success: true, data: { data: path.includes('activities') ? [visit]
    : [row, { ...row, id: 'l2', status: 'CONVERTED' }, { ...row, ownerId: 'peer' }] } }) } as unknown as ApiClient;
  expect(await loadVisits(api, scope, 0)).toMatchObject([{ kind: 'lead', target: 'l1' }]);
  expect(await loadAssigned(api, scope, 'lead', ['l1'])).toMatchObject([{ id: 'l1', name: 'Amina' }]);
});

it('brings the next visit into the offline set even when it falls on page six', async () => {
  const scope = { tenantId: 'a', userId: 'rep' };
  const records = Array.from({ length: 501 }, (_, i) => ({ id: String(i), ownerId: 'rep', firstName: 'Customer' }));
  const visit = { id: 'm', subject: 'Visit', type: 'MEETING', ownerId: 'rep', status: 'PLANNED',
    contactId: '500', startDate: new Date(60_000).toISOString() };
  const api = { get: async (path: string) => {
    const offset = (Number(new URL(path, 'https://example.test').searchParams.get('page') || '1') - 1) * 100;
    if (path.includes('activities')) return { success: true, data: { data: [
      visit, { ...visit, ownerId: 'peer' }, { ...visit, tenantId: 'b' }, { ...visit, status: 'CANCELLED' },
    ] } };
    return { success: true, data: { total: records.length, data: records.slice(offset, offset + 100) } };
  } } as unknown as ApiClient;
  const visits = await loadVisits(api, scope, 0);
  expect(visits).toHaveLength(1);
  const rows = await loadAssigned(api, scope, 'contact', visits.map(v => v.target!));
  expect(rows).toHaveLength(500);
  expect(rows[0].id).toBe('500');
});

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
