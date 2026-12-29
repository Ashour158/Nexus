import { NavigationLocale } from '@/components/layout/navigation-locale';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import InvoiceDetailPage from './page';

const state = vi.hoisted(() => ({
  hold: false, delivery: '', receipts: [] as object[], pay: vi.fn(), post: vi.fn().mockResolvedValue({}), writable: true, error: false, retry: vi.fn(), status: 'PARTIAL', paidAmount: 400,
}));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'invoice1' }) }));
vi.mock('@/components/layout/record-tabs', () => ({ RecordTab: () => null }));
vi.mock('@/components/ui/DualDateDisplay', () => ({ DualDateDisplay: () => null }));
vi.mock('@/components/finance/InvoicePaymentReview', () => ({ InvoicePaymentReview: () => null }));
vi.mock('@/components/finance/InvoiceRegionalActionsPanel', () => ({ InvoiceRegionalActionsPanel: () => null }));
vi.mock('@/hooks/use-confirm', () => ({ useConfirm: () => ({ ConfirmDialog: null, confirm: async () => true }) }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: () => (permission: string) => state.writable || permission === 'invoices:read',
}));
vi.mock('@/lib/api-client', () => ({ apiClients: { finance: { get: async () => [], post: state.post } } }));
vi.mock('@/hooks/use-invoices', () => ({
  invoiceKeys: { all: ['invoices'], detail: (id: string) => ['invoices', id] },
  useInvoice: () => ({ refetch: async () => ({isError:false}),data: {
    deliveryConfigured:true,sentAt:state.delivery ? '2026-12-10' : null,
    customerDelivery:state.delivery ? {state:state.delivery,updatedAt:'2026-12-11'} : null,
    serviceBillingHold: state.hold ? 'REVIEW' : undefined,
    id: 'invoice1', issuedAt: '2026-12-10', invoiceNumber: 'INV-6', accountId: 'a', status: state.status, currency: 'EGP',
    subtotal: 1200, total: 1000, discountAmount: 200, paidAmount: state.paidAmount,
    lineItems: [{ productName: 'Service', quantity: 2, listPrice: 600, unitPrice: 500, discountAmount: 100, total: 1000 }],
  } }),
  useInvoicePayments: () => ({ data: state.receipts, isSuccess: !state.error, isError: state.error, refetch: state.retry }),
  useRecordPayment: () => ({ mutate: state.pay }), useVoidInvoice: () => ({}),
}));
function renderPage() {
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><main id="main-content"><InvoiceDetailPage /></main></QueryClientProvider>);
  expect(screen.getAllByRole('main')).toHaveLength(1);
}

afterEach(() => {
  cleanup(); state.retry.mockClear(); state.delivery=""; state.post.mockClear(); sessionStorage.clear();state.pay.mockClear();state.receipts=[];
  Object.assign(state, { hold: false, writable: true, error: false, status: 'PARTIAL', paidAmount: 400 });
});

it.each([true, false])('reloads receipts after issue even when acknowledgement is lost (acknowledged %s)', async acknowledged => {
  state.status = 'DRAFT';
  state.paidAmount = 0;
  if (!acknowledged) state.post.mockRejectedValueOnce(new Error('lost response'));
  renderPage();
  fireEvent.click(screen.getByText('Issue invoice'));
  await waitFor(() => expect(state.retry).toHaveBeenCalledTimes(1));
  expect(state.post).toHaveBeenCalledWith('/invoices/invoice1/send', expect.anything());
});

it('caps amounts to the remaining balance and shows both units of CPQ discount', () => {
  renderPage();
  expect(screen.queryByText('Void')).toBeNull();
  expect(screen.getByText('Service').closest('tr')?.textContent).toMatch(/EGP\s*200/);
  fireEvent.click(screen.getByText('Record Payment'));
  expect(screen.getByRole('spinbutton')).toHaveAttribute('max', '600');
});

it('only submits a double click once and keeps a receipt reference for retries', () => {
  renderPage();
  fireEvent.click(screen.getByText('Record Payment'));
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '100' } });
  const submit = screen.getByText('Save payment');
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(state.pay).toHaveBeenCalledTimes(1);
  const [first, handlers] = state.pay.mock.calls[0]!;
  expect(first.data.reference).toMatch(/^manual-/);
  handlers.onSettled();
  fireEvent.click(submit);
  expect(state.pay.mock.calls[1]?.[0].data.reference).toBe(first.data.reference);
});

it('recovers a committed partial receipt after reload without a second POST', () => {
  renderPage();
  fireEvent.click(screen.getByText('Record Payment'));
  fireEvent.change(screen.getByRole('spinbutton'), {target:{value:'100'}});
  fireEvent.click(screen.getByText('Save payment'));
  const [{data}] = state.pay.mock.calls[0]!;
  cleanup();
  state.receipts = [{ ...data, id:'persisted', status:'COMPLETED', createdAt:'2026-12-01', invoiceId:'invoice1' }];
  renderPage();
  expect(screen.getByText(/Receipt already recorded/)).toBeVisible();
  expect(screen.queryByText('Record Payment')).toBeNull();
  expect(state.pay).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Acknowledge receipt'));
  expect(screen.getByText('Record Payment')).toBeVisible();
});
it('reuses a saved reference and amount when the original POST cannot be found', () => {
  renderPage();
  fireEvent.click(screen.getByText('Record Payment'));
  fireEvent.change(screen.getByRole('spinbutton'), {target:{value:'100'}});
  fireEvent.click(screen.getByText('Save payment'));
  cleanup();
  renderPage();
  fireEvent.click(screen.getByText('Retry same receipt'));
  fireEvent.click(screen.getByText('Save payment'));
  expect(state.pay.mock.calls[1]?.[0].data).toEqual(state.pay.mock.calls[0]?.[0].data);
});
it('reports a failed receipt lookup separately from no receipts', () => {
  state.error = true;
  renderPage();
  expect(screen.queryByText('No payments recorded.')).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  expect(state.retry).toHaveBeenCalledTimes(1);
});

it('does not expose payment or void controls to readers', () => {
  Object.assign(state, { hold: false, writable: false, status: 'SENT', paidAmount: 0 });
  renderPage();
  expect(screen.queryByText('Void')).toBeNull();
  expect(screen.queryByText('Record Payment')).toBeNull();
  expect(screen.getByText('Download PDF')).toHaveAttribute('href', '/api/finance/invoices/invoice1/pdf');
});

it('posts line credits with an audit reason and a retry reference', async () => {
  renderPage();
  fireEvent.change(await screen.findByLabelText('Correction'), { target: { value: 'line:0' } });
  fireEvent.change(screen.getByLabelText('Reference'), { target: { value: 'CN-101' } });
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Return' } });
  fireEvent.click(screen.getByText('Post correction'));
  await vi.waitFor(() => expect(state.post).toHaveBeenCalledWith('/invoices/invoice1/credits',
    { lineIndex: 0, reference: 'CN-101', reason: 'Return' }));
});

it('retries delivery without reissuing and removes the action once confirmed',async()=>{
  state.delivery='FAILED';
  renderPage();
  expect(screen.getByText(/Delivery failed/)).toBeVisible();
  fireEvent.click(screen.getByText('Retry delivery'));
  await waitFor(()=>expect(state.post).toHaveBeenCalledWith('/invoices/invoice1/delivery',{confirm:true}));
  expect(state.post).toHaveBeenCalledTimes(1);
  cleanup();
  state.delivery='DELIVERED';
  renderPage();
  expect(screen.getByText(/Delivered. Provider confirmation/)).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});

it('blocks issue and displays Arabic recovery guidance for service drafts on hold', () => {
  state.status = 'DRAFT';
  state.paidAmount = 0;
  state.hold = true;
  render(<NavigationLocale.Provider value="ar"><QueryClientProvider client={new QueryClient()}>
    <InvoiceDetailPage />
  </QueryClientProvider></NavigationLocale.Provider>);
  expect(screen.getByText('إصدار الفاتورة')).toBeDisabled();
  expect(screen.getByText(/الإصدار موقوف/)).toBeVisible();
  expect(screen.getByText('تحقق مجددًا')).toBeVisible();
  expect(screen.getByText('إلغاء الفاتورة')).toBeVisible();
  expect(screen.getByText('لم تُسجّل أي دفعات.')).toBeVisible();
  expect(state.post).not.toHaveBeenCalled();
});
