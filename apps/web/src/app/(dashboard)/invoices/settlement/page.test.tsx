import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SettlementPage from './page';

const fixture = vi.hoisted(() => ({ reviewer: true, post: vi.fn(), submittedBy: 'other' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('invoiceId=i1') }));
vi.mock('@/components/finance/CreditPanel', () => ({ CreditPanel: () => null }));
vi.mock('@/hooks/use-invoices', () => ({ useInvoice: () => ({
  data: { id: 'i1', status: 'PARTIAL', invoiceNumber: 'INV-1', currency: 'EGP' },
}) }));
vi.mock('@/stores/auth.store', () => ({ useAuthStore: () => ({
  userId: 'finance', tenantId: 't1', hasPermission: (p: string) => p === 'invoices:read' || fixture.reviewer,
}) }));
vi.mock('@/lib/api-client', () => ({ apiClients: { finance: {
  post: fixture.post,
  get: async () => ({ netPayableAmount: '990.00', pendingChequeAmount: '50.00', outstandingAmount: '540.00',
    cheques: [], proofs: [{ id: 'proof1', submittedBy: fixture.submittedBy, status: 'PENDING_FINANCE_VERIFICATION', amount: '400.00' }] }),
} } }));

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><SettlementPage /></QueryClientProvider>);
}
afterEach(() => { cleanup(); fixture.post.mockReset(); fixture.reviewer = true; fixture.submittedBy = 'other'; });

it('shows server balances and leaves a failed transfer draft intact', async () => {
  fixture.post.mockRejectedValueOnce(new Error('unavailable'));
  mount();
  await screen.findByText('EGP 540.00');
  const proof = screen.getByLabelText('Transfer reference');
  fireEvent.change(proof, { target: { value: 'TRX-4' } });
  fireEvent.change(screen.getAllByLabelText('Amount (EGP)')[0]!, { target: { value: '12.90' } });
  fireEvent.change(screen.getByLabelText('Stored document key'), { target: { value: 'docs/4' } });
  fireEvent.change(screen.getByLabelText('File name'), { target: { value: 'proof.pdf' } });
  fireEvent.click(screen.getByText('Submit proof'));
  await screen.findByRole('alert');
  expect(proof).toHaveValue('TRX-4');
  expect(fixture.post).toHaveBeenCalledWith('/invoices/i1/proofs', {
    amount: '12.90', currency: 'EGP', reference: 'TRX-4', attachment: { storageKey: 'docs/4', fileName: 'proof.pdf' },
  });
});
it('requires a different reviewer for settlement', async () => {
  fixture.submittedBy = 'finance';
  mount();
  await screen.findByText(/Another reviewer/);
  expect(screen.queryByText('Save review')).toBeNull();
});
it('a reader can submit proof but cannot verify it or deposit cheques', async () => {
  fixture.reviewer = false;
  mount();
  await screen.findByText('Submit proof');
  expect(screen.queryByText('Save review')).toBeNull();
  expect(screen.queryByText('Receive cheque')).toBeNull();
});
it('submits only the selected review outcome', async () => {
  fixture.post.mockResolvedValue({});
  mount();
  fireEvent.change(await screen.findByLabelText('Review decision'), { target: { value: 'VERIFY' } });
  fireEvent.click(screen.getByText('Save review'));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledWith('/invoices/i1/proofs/proof1/review', { decision: 'VERIFY' }));
});
