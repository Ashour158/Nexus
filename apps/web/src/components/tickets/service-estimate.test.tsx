import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ServiceEstimatePanel } from './service-estimate';

const fixture = vi.hoisted(() => ({ get: vi.fn(), grants: new Set<string>() }));
vi.mock('@/lib/api-client', () => ({ apiClients: { finance: fixture } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({
    tenantId: 'tenant', userId: 'seller', hasPermission: (p: string) => fixture.grants.has(p),
  }),
}));
const mount = () => render(<QueryClientProvider client={new QueryClient()}>
  <ServiceEstimatePanel ticketId="case-1" />
</QueryClientProvider>);
beforeEach(() => {
  vi.resetAllMocks();
  fixture.grants = new Set(['tickets:read', 'quotes:read', 'quotes:create', 'invoices:read']);
});
afterEach(cleanup);

it('does not request financial history for support-only viewers', () => {
  fixture.grants.delete('quotes:read');
  mount();
  expect(fixture.get).not.toHaveBeenCalled();
});

it('offers a service quote only on a successful empty response', async () => {
  fixture.get.mockResolvedValue({ linked: false });
  mount();
  expect((await screen.findByRole('link', { name: 'Prepare a service quote' })).getAttribute('href'))
    .toBe('/quotes/new?serviceTicketId=case-1');
});

it('does not offer a duplicate quote when the existing record is inaccessible', async () => {
  fixture.get.mockRejectedValue(new Error('denied'));
  mount();
  await screen.findByRole('alert');
  expect(screen.queryByRole('link')).toBeNull();
});

it('distinguishes the estimate, order, invoice, receipts and credits', async () => {
  fixture.get.mockResolvedValue({
    linked: true, quote: { id: 'q', quoteNumber: 'Q1', status: 'CONVERTED', currency: 'KWD', total: '35.501' },
    order: { id: 'o', orderNumber: 'SO1', status: 'FULFILLED' }, approvedAt: '2026-01-01T00:00:00Z',
    invoice: { id: 'i', invoiceNumber: 'I1', status: 'PARTIAL', total: '35.501', paidAmount: '11.123', creditedAmount: '2.345' },
  });
  mount();
  await screen.findByText(/Invoiced 35.501 · Paid 11.123 · Credited 2.345 KWD/);
  expect(screen.getAllByRole('link').map(row => row.getAttribute('href'))).toEqual(['/quotes/q', '/orders/o', '/invoices/i']);
});
