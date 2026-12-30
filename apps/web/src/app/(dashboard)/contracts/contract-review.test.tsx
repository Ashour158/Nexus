import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ContractReview } from './contract-review';
import type { Contract } from './page';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClients: { finance: api } }));

const draft: Contract = {
  id: 'draft', accountId: 'buyer', ownerId: 'staff-123', version: 1, contractNumber: 'CTR-1',
  name: 'Service', status: 'DRAFT', createdAt: '2026-12-01', totalValue: '100', currency: 'USD',
  terms: 'Original terms', customFields: { importantClauses: 'Call before renewal' },
  startDate: null, endDate: null, renewalDealId: null, autoRenew: false,
  annualUpliftPct: '0', renewalNoticeDays: 30, renewalTermDays: 365,
  lineItems: [{ description: 'Service', quantity: 1, unitPrice: '100' }],
};

function review() {
  const onSigned = vi.fn();
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const panel = (contract: Contract) => <QueryClientProvider client={client}>
    <ContractReview contract={contract} userId="fin-12345" accountName={() => 'Buyer'}
      ownerName={() => 'Owner'} onClose={vi.fn()} onSigned={onSigned} />
  </QueryClientProvider>;
  const view = render(panel(draft));
  return { onSigned, refresh: (contract: Contract) => view.rerender(panel(contract)) };
}

it('pins the reviewed revision across background refreshes and requires fresh confirmation after a conflict', async () => {
  const revised = { ...draft, version: 2, totalValue: '250', terms: 'Revised terms', renewalNoticeDays: 60,
    lineItems: [{ description: 'Maintenance', quantity: 2, unitPrice: '125' }] };
  api.post.mockRejectedValueOnce({ response: { status: 409 } }).mockResolvedValueOnce({});
  api.get.mockResolvedValueOnce(revised);
  const { onSigned, refresh } = review();
  const originalSign = screen.getByRole('button', { name: 'Sign version 1' });
  expect(originalSign).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox'));
  refresh(revised);
  fireEvent.click(originalSign);
  const retry = await screen.findByRole('button', { name: 'Sign version 2' });
  expect(api.post).toHaveBeenNthCalledWith(1, '/contracts/draft/sign', { expectedVersion: 1 });
  expect(api.get).toHaveBeenCalledWith('/contracts/draft');
  expect(onSigned).not.toHaveBeenCalled();
  expect(screen.getByText('Previous · USD 100')).toBeVisible();
  expect(screen.getByText('Current · USD 250')).toBeVisible();
  expect(screen.getByText('Previous · Original terms')).toBeVisible();
  expect(screen.getByText('Current · Revised terms')).toBeVisible();
  expect(screen.getByText(/Maintenance · 2 × USD 125/)).toBeVisible();
  expect(screen.getByText(/60 days’ notice/)).toBeVisible();
  expect(screen.getByText('Call before renewal')).toBeVisible();
  expect(retry).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(retry);
  await waitFor(() => expect(onSigned).toHaveBeenCalledOnce());
  expect(api.post).toHaveBeenNthCalledWith(2, '/contracts/draft/sign', { expectedVersion: 2 });
});

it('prevents a second approval when another signer already activated the contract', async () => {
  api.post.mockRejectedValueOnce({ response: { status: 409 } });
  api.get.mockResolvedValueOnce({ ...draft, version: 2, status: 'ACTIVE' });
  review();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Sign version 1' }));
  expect(await screen.findByText(/You cannot sign this version/)).toBeVisible();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByRole('button', { name: 'Sign version 2' })).toBeDisabled();
});
