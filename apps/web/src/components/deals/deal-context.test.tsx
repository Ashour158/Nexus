import { render, screen } from '@testing-library/react';
import type { Deal } from '@nexus/shared-types';
import { expect, it, vi } from 'vitest';
import { DealCard } from './deal-card';
import { nextActivity } from './use-deal-context';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClients: { activities: { get } } }));

it('looks past the first page for a pending activity for this deal only', async () => {
  get.mockResolvedValueOnce({ data: [{ dealId: 'd', subject: 'Old', status: 'CANCELLED' }], page: 1, totalPages: 2 })
    .mockResolvedValueOnce({ data: [{ dealId: 'd', subject: 'Call', status: 'PLANNED' }], page: 2, totalPages: 2 });
  expect(await nextActivity('d', new AbortController().signal)).toMatchObject({ subject: 'Call' });
  expect(get).toHaveBeenLastCalledWith('/activities', expect.objectContaining({ params: { dealId: 'd', page: 2, limit: 100 } }));
});

it('only marks known empty schedules and uses actual stage entry, not last edit', () => {
  const deal = { id: 'd', name: 'Renewal', amount: '10', currency: 'USD', status: 'OPEN',
    stageEnteredAt: new Date(Date.now() - 8 * 86400000).toISOString(), updatedAt: new Date().toISOString() } as unknown as Deal;
  const view = render(<DealCard deal={deal} rottenDays={8} />);
  expect(screen.getByText(/8 days in stage · Stale/)).toBeInTheDocument();
  expect(screen.queryByText(/No next activity/)).toBeNull();
  view.rerender(<DealCard deal={deal} rottenDays={10} hasNextActivity={false} />);
  expect(screen.getByText('No next activity')).toBeInTheDocument();
  expect(screen.queryByText(/Stale/)).toBeNull();
});
