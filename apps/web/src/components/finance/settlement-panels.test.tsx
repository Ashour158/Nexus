import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClients } from '@/lib/api-client';
import { PaymentSchedulePanel, ScheduleHistory } from './PaymentSchedulePanel';
import { ContractSettlementDialog } from './ContractSettlementDialog';

vi.mock('@/lib/api-client', () => ({
  apiClients: { tickets: { get: vi.fn() }, finance: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } },
}));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ tenantId: 'tenant', userId: 'finance', hasPermission: () => true }),
}));
vi.mock('@/hooks/use-deals', () => ({
  useDeals: () => ({ data: { data: [
    { id: 'deal', name: 'Renew annual plan', accountId: 'customer' },
    { id: 'other', name: 'Different customer', accountId: 'other' },
  ] } }),
}));
vi.mock('@/hooks/use-products', () => ({
  useProducts: () => ({ data: { data: [
    { id: 'prod', name: 'Annual license', listPrice: '365.00', currency: 'EGP', sku: 'AL' },
    { id: 'different', name: 'Different currency', listPrice: '5', currency: 'USD', sku: 'US' },
  ] } }),
}));

const doc = { id: 'doc', total: '145.21', currency: 'EGP', status: 'DRAFT' };
const contract = {
  id: 'contract', name: 'Annual support', accountId: 'customer', currency: 'EGP', autoRenew: false,
  startDate: '2027-01-01T00:00:00.000Z', endDate: '2028-01-01T00:00:00.000Z',
  renewalDealId: null, renewalNoticeDays: 30, annualUpliftPct: '0',
};
function mount(node: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}
const button = (name: string) => screen.findByRole('button', { name });
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const api = apiClients.finance;

describe('settlement controls', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.get).mockResolvedValue(null);
    vi.mocked(apiClients.tickets.get).mockResolvedValue({ risk: 'REVIEW' });
  });
  afterEach(cleanup);

  it('keeps malformed schedules out of the editor and reports the failure', async () => {
    vi.mocked(api.get).mockResolvedValueOnce([]);
    mount(<PaymentSchedulePanel source="quotes" document={doc} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the payment schedule.');
    expect(screen.queryByRole('button', { name: 'Split into milestones' })).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('rejects a fractional discrepancy and preserves the entered precision and UTC date', async () => {
    mount(<PaymentSchedulePanel source="quotes" document={doc} />);
    fireEvent.click(await button('Split into milestones'));
    fill('% share 1', '49.9999');
    expect(await button('Save schedule')).toBeDisabled();
    fill('% share 2', '50.0001');
    fill('Trigger 2', 'FIXED_DATE');
    fill('Due date (UTC) 2', '2027-01-15');
    fireEvent.click(await button('Save schedule'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/quotes/doc/payment-schedule', {
      milestones: [
        { label: 'Deposit', trigger: 'ON_ACCEPTANCE', percentage: '49.9999' },
        { label: 'Delivery', trigger: 'FIXED_DATE', percentage: '50.0001', dueAt: '2027-01-15T00:00:00.000Z' },
      ],
    }));
  });

  it('shows a stale schedule and submits an explicit versioned revision with the original UTC time', async () => {
    const dueAt = '2027-01-15T12:30:00.000Z';
    const schedule = { id: 's', total: '100', currency: 'KWD', milestones: [
      { id: 'm', label: 'Final', trigger: 'FIXED_DATE', amount: '100', dueAt },
    ] };
    vi.mocked(api.get).mockResolvedValue(schedule);
    mount(<PaymentSchedulePanel source="quotes" document={{ ...doc, currency: 'KWD', total: '101.001', version: 7 }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Revise milestones');
    fireEvent.click(await button('Revise milestones'));
    expect(await button('Save schedule revision')).toBeDisabled();
    fill('KWD share 1', '101.001');
    fireEvent.click(await button('Cancel revision'));
    expect(api.patch).not.toHaveBeenCalled();
    fireEvent.click(await button('Revise milestones'));
    fill('KWD share 1', '101.001');
    fireEvent.click(await button('Save schedule revision'));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/quotes/doc/payment-schedule', {
      scheduleId: 's', expectedVersion: 7,
      milestones: [{ label: 'Final', trigger: 'FIXED_DATE', amount: '101.001', dueAt }],
    }));
    expect(api.post).not.toHaveBeenCalled();
  });

  it.each([409, 412])('blocks a rejected revision until the latest quote loads after HTTP %i', async status => {
    const schedule = { id: 's', currency: doc.currency, total: doc.total, milestones: [
      { id: 'm', label: 'Final', amount: doc.total, trigger: 'ON_ACCEPTANCE' },
    ] };
    vi.mocked(api.get).mockResolvedValueOnce(schedule).mockResolvedValue({
      ...schedule, milestones: [{ ...schedule.milestones[0], id: 'new', label: 'Completion' }],
    });
    vi.mocked(api.patch).mockRejectedValueOnce({ response: { status }, message: 'Quote with this version already exists' });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = (version: number) => <QueryClientProvider client={client}>
      <PaymentSchedulePanel source="quotes" document={{ ...doc, version }} />
    </QueryClientProvider>;
    const { rerender } = render(panel(7));
    fireEvent.click(await button('Revise milestones'));
    fill('Milestone 1', 'Outdated edit');
    fireEvent.click(await button('Save schedule revision'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/quote changed.*refresh/i);
    expect(screen.queryByRole('button', { name: 'Save schedule revision' })).toBeNull();
    await screen.findByText('Completion');
    fireEvent.click(await button('Cancel revision'));
    expect(await button('Revise milestones')).toBeDisabled();
    rerender(panel(8));
    fireEvent.click(await button('Revise milestones'));
    expect(screen.getByLabelText('Milestone 1')).toHaveValue('Completion');
    expect(api.patch).toHaveBeenCalledOnce();
  });

  it('shows old and new payment terms from the saved snapshot', () => {
    const terms = { currency: 'KWD', total: '10', milestones: [
      { id: 'm', amount: '10', label: 'Deposit', trigger: 'ON_ACCEPTANCE' },
    ] };
    mount(<ScheduleHistory snapshot={{ previousSchedule: terms, paymentSchedule: {
      currency: 'KWD', total: '11.001', milestones: [
        { id: 'n', amount: '11.001', label: 'Balance', trigger: 'ON_DELIVERY' },
      ],
    } }} />);
    fireEvent.click(screen.getByText('Payment schedule changes'));
    expect(screen.getByText('Before · KWD 10')).toBeVisible();
    expect(screen.getByText('Balance · On delivery · KWD 11.001')).toBeVisible();
  });

  it('hides revision controls for billed milestones', async () => {
    vi.mocked(api.get).mockResolvedValue({ id: 's', currency: doc.currency, total: doc.total,
      milestones: [{ id: 'm', label: 'Final', amount: doc.total, trigger: 'ON_ACCEPTANCE', invoiceId: 'i' }] });
    mount(<PaymentSchedulePanel source="quotes" document={{ ...doc, version: 5 }} />);
    await screen.findByRole('link', { name: 'View invoice' });
    expect(screen.queryByRole('button', { name: 'Revise milestones' })).toBeNull();
  });

  it('requires fixed amounts to match the original order exactly', async () => {
    mount(<PaymentSchedulePanel source="orders" document={doc} />);
    fireEvent.click(await button('Split into milestones'));
    fill('Split by', 'amount');
    fill('EGP share 1', '145.11');
    fill('EGP share 2', '0.09');
    expect(await button('Save schedule')).toBeDisabled();
    fill('EGP share 2', '0.10');
    expect(await button('Save schedule')).toBeEnabled();
  });

  it('runs a due milestone and links the resulting invoice after refresh', async () => {
    const schedule = {
      acceptedAt: '2020-01-01', currency: 'EGP',
      milestones: [{ id: 'm', label: 'Deposit', amount: '50', trigger: 'ON_ACCEPTANCE', dueAt: '2020-01-01' }],
    };
    vi.mocked(api.get).mockResolvedValueOnce(schedule).mockResolvedValue({
      ...schedule, milestones: [{ ...schedule.milestones[0], invoiceId: 'invoice' }],
    });
    mount(<PaymentSchedulePanel source="orders" document={{ ...doc, status: 'CONFIRMED' }} />);
    fireEvent.click(await button('Invoice due milestones'));
    expect(await screen.findByRole('link', { name: 'View invoice' })).toHaveAttribute('href', '/invoices/invoice');
    expect(api.post).toHaveBeenCalledWith('/orders/doc/payment-schedule/run', {});
    expect(screen.queryByRole('button', { name: 'Invoice due milestones' })).toBeNull();
  });

  it('limits renewal choices to this account and saves the exact uplift', async () => {
    mount(<ContractSettlementDialog contract={contract} />);
    fireEvent.click(await button('Manage renewal'));
    await screen.findByText(/Open support issues/);
    expect(screen.queryByText('Different customer')).toBeNull();
    expect(await button('Get renewal quote')).toBeDisabled();
    fill('Renewal deal', 'deal');
    fill('Annual uplift (%)', '4.1250');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(await button('Save terms'));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/contracts/contract/renewal-terms', {
      dealId: 'deal', autoRenew: true, renewalNoticeDays: 30, annualUpliftPct: '4.1250',
    }));
  });

  it('opens a draft for review only after a successful response', async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new Error('Outside the renewal notice window.'))
      .mockResolvedValueOnce({ id: 'renewal', quoteNumber: 'REN-1' });
    mount(<ContractSettlementDialog contract={{ ...contract, renewalDealId: 'deal' }} />);
    fireEvent.click(await button('Manage renewal'));
    fireEvent.click(await button('Get renewal quote'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Outside the renewal notice window.');
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(await button('Get renewal quote'));
    expect(await screen.findByRole('link', { name: 'Review REN-1' })).toHaveAttribute('href', '/quotes/renewal');
  });

  it('restricts product currency and displays the authoritative prorated charge', async () => {
    vi.mocked(api.post).mockResolvedValue({ charge: '184.00', remainingDays: 184, billingPeriodDays: 365 });
    mount(<ContractSettlementDialog contract={contract} />);
    fireEvent.click(await button('Manage renewal'));
    fireEvent.click(await button('Add or upgrade product'));
    expect(screen.queryByText(/Different currency/)).toBeNull();
    fill('Product', 'prod');
    fill('Change takes effect', '2027-07-01');
    fireEvent.click(await button('Apply subscription change'));
    expect(await screen.findByRole('status')).toHaveTextContent('184 of 365 days EGP 184.00');
    expect(api.post).toHaveBeenCalledWith('/contracts/contract/co-term', {
      billingPeriod: 'ANNUAL', productId: 'prod', planName: 'Annual license',
      unitPrice: '365.00', quantity: 1, billingPeriodStart: contract.startDate,
      effectiveDate: '2027-07-01T00:00:00.000Z',
    });
  });
});
