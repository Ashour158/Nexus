import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommercialTab } from '../deals/commercial-tab';
import { QuoteHandoff } from './QuoteHandoff';
import { deliveryState, useOfferSummaries } from './offer-followup';
import { RenewalReview, renewalAgenda } from './renewal-review';
import type { Quote } from '@/hooks/use-quotes';

const client = vi.hoisted(() => ({
  finance: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
  crm: { get: vi.fn() },
  tickets: { get: vi.fn() },
  activities: { get: vi.fn(), post: vi.fn() },
  comms: { get: vi.fn(), post: vi.fn() },
}));
vi.mock('@/lib/api-client', () => ({ apiClients: client }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ tenantId: 'tenant', userId: 'rep', hasPermission: () => true }),
}));
function mount(node: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}
const quote = { id: 'q', tenantId: 'tenant', accountId: 'a', dealId: 'd', contactId: 'b', ownerId: 'rep',
  version: 2, quoteNumber: 'Q123', status: 'SENT' } as Quote;
const actions = { allowed: [], blocked: {}, unavailable: false, signaturePending: false, refresh: vi.fn() };
const day = 86_400_000;
const now = Date.parse('2026-12-21T12:00:00Z');
const term = (id: string, notice: number, days: number) => ({
  id, status: 'ACTIVE', renewalNoticeDays: notice, endDate: new Date(now + days * day).toISOString(),
  name: 'Support', accountId: 'a', currency: 'KWD', startDate: null, autoRenew: false, renewalDealId: 'd', annualUpliftPct: '0',
});
beforeEach(() => {
  vi.resetAllMocks();
  client.activities.get.mockResolvedValue({ data: [], total: 0, page: 1, totalPages: 0 });
});
afterEach(cleanup);

describe('Finance on a deal', () => {
  it('finds buyers after page one and excludes contacts outside the quote account', async () => {
    client.crm.get.mockImplementation(async (_path, { params }) => ({
      page: params.page, total: 101, totalPages: 2,
      data: params.page === 1 ? Array.from({ length: 100 }, (_, i) => ({ id: String(i), firstName: 'Other', accountId: 'wrong' })) :
        [{ id: 'last', firstName: 'Elena', accountId: 'a', email: 'elena@example.test' }],
    }));
    mount(<QuoteHandoff quote={{ ...quote, status: 'DRAFT', contactId: null }} actions={actions} />);
    const pick = await screen.findByLabelText('Quote buyer');
    expect(screen.queryAllByRole('option', { name: /Other/ })).toHaveLength(0);
    expect(await screen.findByRole('option', { name: /Elena/ })).toHaveValue('last');
    fireEvent.change(screen.getByLabelText('Find quote buyer'), { target: { value: 'elena' } });
    fireEvent.change(pick, { target: { value: 'last' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save buyer' }));
    await waitFor(() => expect(client.finance.patch).toHaveBeenCalledWith('/quotes/q', { contactId: 'last' }));
  });
  it('only opens a follow-on contract after the server confirms the converted revision', async () => {
    const contract = term('renew', 90, 60);
    client.finance.get.mockResolvedValue({ page: 1, total: 1, totalPages: 1, data: [
      { ...quote, status: 'CONVERTED', renewalContractId: 'renew', renewalFor: contract.endDate },
    ] });
    client.finance.post.mockRejectedValueOnce(new Error('Conflict')).mockResolvedValueOnce({
      id: 'next', contractNumber: 'CTR-2', status: 'DRAFT',
    });
    mount(<RenewalReview contract={contract} now={now} />);
    fireEvent.click(screen.getByRole('button', { name: /Show contact/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Prepare or open next contract' }));
    await screen.findByText(/Could not confirm the next contract/);
    expect(screen.queryByRole('link', { name: /Review CTR/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Prepare or open next contract' }));
    expect(await screen.findByRole('link', { name: /Review CTR-2/ })).toHaveAttribute('href', '/contracts?contractId=next');
    expect(client.finance.post).toHaveBeenCalledWith('/contracts/renew/renewal-handoff', { quoteId: 'q', expectedVersion: 2 });
  });
  it.each(['quotes', 'orders'] as const)('warns about incomplete %s and retries the hierarchy', async kind => {
    const page = { data: [], total: 0, page: 1, totalPages: 0 };
    client.finance.get.mockResolvedValueOnce({ ...page, hierarchyUnavailable: true }).mockResolvedValueOnce(page);
    mount(<CommercialTab dealId="d" kind={kind} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Team totals are incomplete');
    fireEvent.click(screen.getByRole('button', { name: 'Retry team lookup' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(client.finance.get).toHaveBeenCalledTimes(2);
  });
  it.each(['orders', 'quotes'] as const)('reads every page and links the last %s record without rounding', async kind => {
    client.finance.get.mockImplementation(async (path, { params }) => {
      expect(path).toBe('/' + kind);
      expect(params).toMatchObject({ dealId: 'd', limit: 50 });
      return { page: params.page, total: 51, totalPages: 2,
        data: Array.from({ length: params.page === 1 ? 50 : 1 }, (_, index) => {
          const id = String(index + 1 + (params.page - 1) * 50);
          return { id, dealId: 'd', currency: 'KWD', status: 'DRAFT', ...(kind === 'quotes' ?
            { quoteNumber: 'Q' + id, version: 3, totalAmount: '12.345' } : { orderNumber: 'O' + id, total: '12.345' }) };
        }) };
    });
    mount(<CommercialTab dealId="d" kind={kind} />);
    expect(await screen.findByRole('link', { name: kind === 'quotes' ? 'Q51' : 'O51' })).toHaveAttribute('href', '/' + kind + '/51');
    expect(screen.getAllByText('12.345 KWD')).toHaveLength(51);
    if (kind === 'quotes') expect(screen.getAllByText(/Rev 3/)).toHaveLength(51);
  });
  it.each([403, 503])('does not report no records on HTTP %i', async status => {
    client.finance.get.mockRejectedValue({ isAxiosError: true, response: { status } });
    mount(<CommercialTab dealId="d" kind="orders" />);
    expect(await screen.findByRole('alert')).toHaveTextContent(status === 403 ? /permission/ : /Finance could not load/);
    expect(screen.queryByText('No orders')).toBeNull();
  });
  it('rejects an unfiltered list instead of showing another deal', async () => {
    client.finance.get.mockResolvedValue({ page: 1, total: 1, totalPages: 1, data: [{ id: 'q', dealId: 'other' }] });
    mount(<CommercialTab dealId="d" kind="quotes" />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Finance could not load/);
  });
});

describe('offer follow-up', () => {
  it.each(['PENDING', 'QUEUED', 'PROCESSING'])('stops polling %s even without a usable release timestamp', status => {
    const sentAt = new Date(now).toISOString();
    expect(deliveryState({ status }, sentAt, now, now + 119_999)).toEqual({ status, poll: 5000 });
    for (const when of [sentAt, undefined, 'invalid', new Date(now + day).toISOString()]) {
      expect(deliveryState({ status }, when, now, now + 120_000)).toEqual({ status: 'STALE', poll: false });
    }
  });
  it('bounds transport acknowledgement polling without treating acceptance as buyer delivery', () => {
    expect(deliveryState({ status: 'SENT' }, null, now, now + 599_999)).toEqual({ status: 'SENT', poll: 30_000 });
    expect(deliveryState({ status: 'SENT' }, null, now, now + 600_000)).toEqual({ status: 'SENT', poll: false });
    expect(deliveryState({ status: 'DELIVERED', deliveryDisabled: true }, null, now, now + day))
      .toEqual({ status: 'DELIVERED', poll: false });
  });
  it.each([
    [{ status: 'PENDING' }, /still unconfirmed/],
    [{ status: 'DISABLED' }, /delivery is disabled/],
    [{ status: 'UNAVAILABLE' }, /Delivery status unavailable/],
    [{ status: 'FAILED', deliveryDisabled: true }, /delivery is disabled/],
  ] as const)('reports %j in both views and permits only a read-only recheck', async (receipt, label) => {
    const released = { ...quote, sentAt: new Date(Date.now() - day).toISOString() };
    client.comms.get.mockResolvedValue(receipt);
    function Register() {
      const summary = useOfferSummaries([released]);
      return summary(quote.id);
    }
    mount(<><Register /><QuoteHandoff quote={released} actions={actions} /></>);
    await screen.findByRole('link', { name: label });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(label));
    expect(screen.queryByRole('button', { name: 'Retry email' })).toBeNull();
    expect(screen.queryByText(/Waiting for the mail queue|Waiting for buyer acceptance/)).toBeNull();
    client.comms.get.mockResolvedValue({ status: 'DELIVERED', to: 'buyer@example.test' });
    fireEvent.click(screen.getByRole('button', { name: 'Check delivery' }));
    await screen.findByText(/Delivered to buyer@example.test/);
    expect(client.comms.post).not.toHaveBeenCalled();
  });
  it('does not treat a failed receipt lookup as a failed send', async () => {
    client.comms.get.mockRejectedValue(new Error('unavailable'));
    mount(<QuoteHandoff quote={quote} actions={actions} />);
    await screen.findByText(/Delivery status unavailable/);
    expect(screen.queryByRole('button', { name: 'Retry email' })).toBeNull();
    expect(client.comms.get).toHaveBeenCalledTimes(1);
    expect(client.comms.post).not.toHaveBeenCalled();
  });
  it.each(['HELD', 'SUPPRESSED'])('flags %s on the register and detail page without offering a send retry', async status => {
    client.comms.get.mockResolvedValue({ status });
    function Register() {
      const summary = useOfferSummaries([quote]);
      return summary(quote.id);
    }
    mount(<><Register /><QuoteHandoff quote={quote} actions={actions} /></>);
    const message = status === 'HELD' ? /Delivery on hold/ : /Delivery suppressed/;
    expect(await screen.findByRole('link', { name: message })).toHaveAttribute('href', '/quotes/q');
    await waitFor(() => expect(screen.getAllByText(/Delivery owner · You/)).toHaveLength(2));
    expect(screen.getByRole('status')).toHaveTextContent(/No email sent/);
    expect(screen.queryByText(/Waiting for the mail queue|Waiting for buyer acceptance/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry email' })).toBeNull();
  });
  it.each(['FAILED', 'QUEUED', 'SENT', 'DELIVERED'])('shows the responsible party for %s', async status => {
    client.comms.get.mockResolvedValue({ status, to: 'buyer@example.invalid' });
    mount(<QuoteHandoff quote={quote} actions={actions} />);
    await screen.findByText('No follow-up date');
    if (status === 'FAILED') {
      await screen.findByText(/Delivery owner · You/);
      fireEvent.click(screen.getByRole('button', { name: 'Retry email' }));
      await waitFor(() => expect(client.comms.post).toHaveBeenCalledWith('/quote-delivery/q', {}));
    }
    if (status === 'QUEUED') await screen.findByText('Awaiting email delivery.');
    if (status === 'SENT') await screen.findByText(/Awaiting delivery confirmation/);
    if (status === 'DELIVERED') await screen.findByText(/Waiting for buyer acceptance/);
    else expect(screen.queryByText(/Waiting for buyer acceptance/)).toBeNull();
  });
  it('adds a dated task to this offer and reloads its due date', async () => {
    client.comms.get.mockResolvedValue({ status: 'DELIVERED' });
    const input = '2027-02-02T15:30';
    const dueDate = new Date(input).toISOString();
    mount(<QuoteHandoff quote={quote} actions={actions} />);
    fireEvent.change(await screen.findByLabelText(/Follow up in my local time/), { target: { value: input } });
    client.activities.get.mockResolvedValue({ data: [{ dueDate }] });
    fireEvent.click(screen.getByRole('button', { name: 'Add my task' }));
    await waitFor(() => expect(client.activities.post).toHaveBeenCalledWith('/activities',
      expect.objectContaining({ entityType: 'QUOTE', entityId: 'q', ownerId: 'rep', dueDate })));
    await waitFor(() => expect(screen.queryByText('No follow-up date')).toBeNull());
  });
});

describe('renewals', () => {
  it('orders by notice deadline and includes long-notice deals outside the expiry bucket', () => {
    const agenda = renewalAgenda([term('30', 30, 25), term('60', 60, 60), term('90', 90, 60),
      term('later', 30, 31), { ...term('done', 90, 1), status: 'RENEWED' }], now);
    expect(agenda.due.map(t => t.id)).toEqual(['90', '30', '60']);
    expect(agenda.expiring.map(t => t.id)).toEqual(['30']);
  });
  it('treats missing support evidence as unknown until a fresh authorized check succeeds', async () => {
    client.tickets.get.mockRejectedValueOnce(new Error('forbidden')).mockResolvedValueOnce({ risk: 'ESCALATE' });
    mount(<RenewalReview contract={{ ...term('renew', 90, 60), renewalDealId: null }} now={now} />);
    expect(client.tickets.get).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Show contact/ }));
    await screen.findByText(/Support status unavailable/);
    expect(screen.queryByText(/No open support/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry support check' }));
    await screen.findByText(/Escalate open support/);
    expect(client.tickets.get).toHaveBeenLastCalledWith('/tickets/renewal-risk', expect.objectContaining({
      params: { contractId: 'renew', accountId: 'a' },
    }));
  });
  it('isolates the current offer and next task from other contracts', async () => {
    const contract = term('renew', 90, 60);
    client.finance.get.mockResolvedValue({ page: 1, total: 2, totalPages: 1, data: [
      { ...quote, id: 'other', quoteNumber: 'QOLD', renewalContractId: 'other', renewalFor: contract.endDate },
      { ...quote, renewalContractId: 'renew', renewalFor: contract.endDate },
    ] });
    client.activities.get.mockImplementation(async (_, { params }) => ({
      data: params.status === 'OPEN' ? [{ id: 'task', subject: 'Check renewal rate' }] :
        [{ id: 'call', type: 'CALL', completedAt: '2026-12-19T12:00:00Z' }], total: 1, totalPages: 1,
    }));
    mount(<RenewalReview contract={contract} now={now} />);
    expect(screen.getByRole('link', { name: 'Review renewal deal' })).toHaveAttribute('href', '/deals/d');
    fireEvent.click(screen.getByRole('button', { name: /Show contact/ }));
    expect(await screen.findByRole('link', { name: 'Q123 · SENT' })).toHaveAttribute('href', '/quotes/q');
    expect(screen.queryByText(/QOLD/)).toBeNull();
    await screen.findByText(/Check renewal rate/);
    await screen.findByText(/Last account or renewal contact · .*2026/);
  });
});
