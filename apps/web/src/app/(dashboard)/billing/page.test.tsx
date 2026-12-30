import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import BillingPage from './page';

const fixture = vi.hoisted(() => ({ read: false, get: vi.fn() }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (state: { hasPermission: (key: string) => boolean }) => unknown) =>
    selector({ hasPermission: key => fixture.read && key === 'invoices:read' }),
}));
vi.mock('@/lib/api-client', () => ({ apiClients: { finance: { get: fixture.get } } }));
vi.mock('@/components/export/ExportButton', () => ({ ExportButton: () => null }));

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><BillingPage /></QueryClientProvider>);
}

it('does not query subscriptions or claim zero totals without access', () => {
  fixture.read = false;
  fixture.get.mockClear();
  open();
  expect(screen.getByRole('alert')).toHaveTextContent('permission to view subscriptions');
  expect(fixture.get).not.toHaveBeenCalled();
  expect(screen.queryByText('Upcoming renewals')).toBeNull();
});

it('shows the actual unwrapped rows and hides cancellation for a reader', async () => {
  fixture.read = true;
  fixture.get.mockResolvedValue({
    items: [{ id: 'sub1', planName: 'Gold plan', status: 'ACTIVE', quantity: 1, unitPrice: '5', mrr: '5',
      currency: 'USD', billingPeriod: 'MONTHLY' }],
    total: 26, limit: 25, page: 1, summary: { activeCount: 26, byCurrency: [{ currency: 'USD', mrr: '130', arr: '1560' }] },
  });
  open();
  expect(await screen.findByText('Gold plan')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  fixture.get.mockResolvedValueOnce({ invoices: [{ id: 'inv1', invoiceNumber: 'INV-005', status: 'PAID' }] });
  fireEvent.click(screen.getByRole('button', { name: 'Recent invoices' }));
  expect(await screen.findByRole('link', { name: 'INV-005' })).toHaveAttribute('href', '/invoices/inv1');
  expect(fixture.get).toHaveBeenLastCalledWith('/subscriptions/sub1', expect.anything());
});
