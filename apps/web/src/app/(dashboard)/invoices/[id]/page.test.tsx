import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import InvoiceDetailPage from './page';

const state = vi.hoisted(() => ({
  writable: true, error: false, retry: vi.fn(), status: 'PARTIAL', paidAmount: 400,
}));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'invoice1' }) }));
vi.mock('@/components/layout/record-tabs', () => ({ RecordTab: () => null }));
vi.mock('@/components/ui/DualDateDisplay', () => ({ DualDateDisplay: () => null }));
vi.mock('@/components/finance/InvoiceRegionalActionsPanel', () => ({ InvoiceRegionalActionsPanel: () => null }));
vi.mock('@/hooks/use-confirm', () => ({ useConfirm: () => ({ ConfirmDialog: null }) }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: () => (permission: string) => state.writable || permission === 'invoices:read',
}));
vi.mock('@/hooks/use-invoices', () => ({
  useInvoice: () => ({ data: {
    id: 'invoice1', invoiceNumber: 'INV-6', accountId: 'a', status: state.status, currency: 'EGP',
    subtotal: 1200, total: 1000, discountAmount: 200, paidAmount: state.paidAmount,
    lineItems: [{ productName: 'Service', quantity: 2, listPrice: 600, unitPrice: 500, discountAmount: 100, total: 1000 }],
  } }),
  useInvoicePayments: () => ({ data: [], isSuccess: !state.error, isError: state.error, refetch: state.retry }),
  useRecordPayment: () => ({}), useVoidInvoice: () => ({}),
}));
afterEach(() => {
  cleanup();
  Object.assign(state, { writable: true, error: false, status: 'PARTIAL', paidAmount: 400 });
});

it('caps amounts to the remaining balance and shows both units of CPQ discount', () => {
  render(<InvoiceDetailPage />);
  expect(screen.queryByText('Void')).toBeNull();
  expect(screen.getByText('Service').closest('tr')?.textContent).toMatch(/EGP\s*200/);
  fireEvent.click(screen.getByText('Record Payment'));
  expect(screen.getByRole('spinbutton')).toHaveAttribute('max', '600');
});

it('reports a failed receipt lookup separately from no receipts', () => {
  state.error = true;
  render(<InvoiceDetailPage />);
  expect(screen.queryByText('No payments recorded.')).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  expect(state.retry).toHaveBeenCalledTimes(1);
});

it('does not expose payment or void controls to readers', () => {
  Object.assign(state, { writable: false, status: 'SENT', paidAmount: 0 });
  render(<InvoiceDetailPage />);
  expect(screen.queryByText('Void')).toBeNull();
  expect(screen.queryByText('Record Payment')).toBeNull();
  expect(screen.getByText('Download PDF')).toHaveAttribute('href', '/api/finance/invoices/invoice1/pdf');
});
