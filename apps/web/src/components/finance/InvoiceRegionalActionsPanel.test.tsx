import { NavigationLocale } from '@/components/layout/navigation-locale';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { InvoiceRegionalActionsPanel } from './InvoiceRegionalActionsPanel';

import { InvoicePaymentReview } from './InvoicePaymentReview';

const auth = vi.hoisted(() => ({ accessToken: 'test', tenantId: 'one', userId: 'actor' }));
const notify = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/toast', () => ({ notify }));
vi.mock('@/stores/auth.store', () => ({ useAuthStore: (read: (store: typeof auth) => unknown) => read(auth) }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  auth.tenantId = 'one';
});
vi.mock('@/hooks/use-confirm', () => ({ useConfirm: () => ({ ConfirmDialog: null }) }));

it('requires explicit provider readiness and respects invoice eligibility', () => {
  const props = { invoiceId: 'one', invoiceNumber: 'INV-1', currency: 'USD', status: 'DRAFT' };
  const { rerender } = render(<InvoiceRegionalActionsPanel {...props} />);
  const pay = screen.getByRole('button', { name: /Generate Payment Link/i });
  const submit = screen.getByRole('button', { name: /Submit for Clearance/i });
  expect(pay).toBeDisabled();
  expect(submit).toBeDisabled();
  rerender(<InvoiceRegionalActionsPanel {...props} enabledProviders={['MOYASAR']} />);
  expect(pay).toBeDisabled();
  rerender(<InvoiceRegionalActionsPanel {...props} status="SENT" enabledProviders={['MOYASAR','ZATCA_SA_V2']} />);
  expect(pay).toBeEnabled();
  expect(submit).toBeEnabled();
  rerender(<InvoiceRegionalActionsPanel {...props} submitted enabledProviders={['ZATCA_SA_V2']} />);
  expect(submit).toBeDisabled();
});

it('labels disabled gateways and the tax selector in Arabic', () => {
  render(<NavigationLocale.Provider value="ar">
    <InvoiceRegionalActionsPanel invoiceId="one" invoiceNumber="INV-1" currency="KWD" status="DRAFT" />
  </NavigationLocale.Provider>);
  expect(screen.getByRole('button', { name: 'إنشاء رابط دفع' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'تقديم للاعتماد' })).toBeDisabled();
  expect(screen.getByLabelText('نظام الامتثال الضريبي')).toBeVisible();
  expect(screen.getByText(/مزوّد الضرائب معطّل/)).toBeVisible();
});

const item = {
  id: 'review', source: 'TAP', action: 'REFUNDED', createdAt: '2026-01-01T08:00:00.000Z',
  result: { gatewayRef: 'tap:charge1', amountMinor: 1999, currency: 'SAR' },
};

it('shows provider exceptions in Arabic and clears a revoked result on refresh', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ success: true, exceptions: [item] }))
    .mockResolvedValueOnce(Response.json({ success: false }, { status: 403 }));
  vi.stubGlobal('fetch', fetcher);
  render(<NavigationLocale.Provider value="ar">
    <InvoicePaymentReview invoiceId="one" currency="SAR" />
  </NavigationLocale.Provider>);
  expect(await screen.findByText('أبلغ المزوّد عن استرداد')).toBeVisible();
  expect(screen.getByText('tap:charge1')).toBeVisible();
  expect(fetcher).toHaveBeenCalledWith('/api/finance/invoices/one/payment-link', expect.objectContaining({
    cache: 'no-store', headers: { Authorization: 'Bearer test' },
  }));
  fireEvent.click(screen.getByRole('button', { name: 'تحديث العمليات' }));
  expect(screen.queryByText('tap:charge1')).toBeNull();
  expect(await screen.findByText(/تعذّر التحقق/)).toBeVisible();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('discards a delayed previous tenant response and distinguishes an absent exception list from no events', async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(pending)
    .mockResolvedValueOnce(Response.json({ success: true, exceptions: [] }))
    .mockResolvedValueOnce(Response.json({ success: true, data: [] })));
  const ui = () => <InvoicePaymentReview invoiceId="same" currency="SAR" />;
  const { rerender } = render(ui());
  auth.tenantId = 'two';
  rerender(ui());
  expect(await screen.findByText(/No payment events/)).toBeVisible();
  await act(async () => { finish(Response.json({ success: true, exceptions: [item] })); });
  expect(screen.queryByText('tap:charge1')).toBeNull();
  fireEvent.click(screen.getByText('Refresh payments'));
  expect(await screen.findByText(/Payment review unavailable/)).toBeVisible();
});

it('exposes only confirmed HTTPS checkout for this provider, currency and outstanding balance', async () => {
  const link = { externalId: 'charge', provider: 'TAP', simulated: false, currency: 'SAR', amount: 100,
    amountMinor: 10000, status: 'INITIATED', paymentUrl: 'https://checkout.example/pay' };
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const props = { invoiceId: 'one', invoiceNumber: 'INV-1', currency: 'SAR', status: 'PARTIAL', enabledProviders: ['TAP'] };
  const { rerender } = render(<InvoiceRegionalActionsPanel {...props} outstanding={100} />);
  const generate = screen.getByRole('button', { name: 'Generate Payment Link' });
  const changes = [{ simulated: true }, { paymentUrl: 'http://checkout.example/pay' }, { currency: 'AED' },
    { amountMinor: 10001 }, { amount: 99, amountMinor: 9900 }, { provider: 'MOYASAR' }, { status: 'PENDING' }];
  for (const [i, change] of changes.entries()) {
    fetcher.mockResolvedValueOnce(Response.json({ success: true, data: { ...link, ...change } }));
    fireEvent.click(generate);
    await waitFor(() => expect(notify.error).toHaveBeenCalledTimes(i + 1));
    expect(screen.queryByRole('link', { name: 'Open secure checkout' })).toBeNull();
  }
  fetcher.mockResolvedValueOnce(Response.json({ success: true, data: link }));
  fireEvent.click(generate);
  expect(await screen.findByRole('link', { name: 'Open secure checkout' })).toHaveAttribute('href', link.paymentUrl);
  rerender(<InvoiceRegionalActionsPanel {...props} outstanding={0} />);
  expect(screen.queryByRole('link', { name: 'Open secure checkout' })).toBeNull();
  expect(generate).toBeDisabled();
});
