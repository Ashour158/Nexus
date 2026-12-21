import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AccountRelations, loadAccountRelations } from './account-relations';
import { apiClients } from '@/lib/api-client';

vi.mock('@/lib/api-client', () => ({
  apiClients: { finance: { get: vi.fn() }, tickets: { getListPage: vi.fn() } },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it.each(['contracts', 'tickets'] as const)('shows the last of 51 %s with a link and readable owner', async kind => {
  const load = kind === 'tickets' ? apiClients.tickets.getListPage : apiClients.finance.get;
  const rows = Array.from({ length: 51 }, (_, i) => ({
    id: 'r' + i, accountId: 'company', subject: 'Case ' + i, name: 'Lease ' + i,
    status: 'OPEN', ownerId: 'internal', assigneeId: 'internal', signatureData: 'private',
  }));
  for (const page of [1, 2]) {
    vi.mocked(load).mockResolvedValueOnce({
      data: rows.slice((page - 1) * 50, page * 50), page, total: 51, limit: 50,
      totalPages: 2, hasPrevPage: page === 2, hasNextPage: page === 1,
    });
  }
  const signal = new AbortController().signal;
  const data = await loadAccountRelations('company', kind, signal);
  expect(load).toHaveBeenNthCalledWith(2, '/' + kind, { params: { accountId: 'company', page: 2, limit: 50 }, signal });
  render(<AccountRelations kind={kind} query={{ isLoading: false, isError: false, data, refetch: vi.fn() }}
    users={[{ id: 'internal', firstName: 'Layla' }]} />);
  expect(screen.getAllByText('Layla')).toHaveLength(51);
  expect(screen.getByRole('link', { name: kind === 'tickets' ? 'Case 50' : 'Lease 50' }).getAttribute('href'))
    .toBe(kind === 'tickets' ? '/tickets/r50' : '/contracts?contractId=r50');
  expect(document.body.textContent).not.toMatch(/internal|private/);
});

it('does not render records returned for another account', async () => {
  vi.mocked(apiClients.finance.get).mockResolvedValueOnce({ data: [{ id: 'wrong', accountId: 'other' }], page: 1 });
  await expect(loadAccountRelations('company', 'contracts', new AbortController().signal))
    .rejects.toThrow('Inconsistent account results');
});
