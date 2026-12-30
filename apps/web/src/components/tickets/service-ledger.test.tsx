import { NavigationLocale } from '@/components/layout/navigation-locale';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ServiceLedger } from './service-ledger';

const fixture = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), permissions: new Set<string>() }));
vi.mock('@/lib/api-client', () => ({ apiClients: { tickets: fixture } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({
    tenantId: 'tenant', userId: 'reviewer', hasPermission: (s: string) => fixture.permissions.has(s),
  }),
}));
const mount = () => render(<QueryClientProvider client={new QueryClient()}>
  <ServiceLedger ticketId="ticket-a" userName={() => 'Alice'} />
</QueryClientProvider>);
const open = () => fireEvent.click(screen.getByRole('button', { name: /Show service costs/ }));
beforeEach(() => {
  vi.resetAllMocks();
  fixture.permissions = new Set(['tickets:read', 'billing:read', 'tickets:update', 'billing:manage']);
  fixture.get.mockResolvedValue({
    entries: [{ id: 'original', category: 'PARTS', amount: '2.345', currency: 'KWD', sourceLine: 'GL-77/1',
      actorId: 'author', createdAt: '2026-12-22T10:00:00Z' }],
    totals: [{ currency: 'KWD', costs: '2.345', revenue: '0.000', contribution: null }], hasMore: false,
  });
});
afterEach(cleanup);

it('never fetches the ledger without both read grants', () => {
  fixture.permissions.delete('billing:read');
  mount();
  expect(screen.queryByText(/Show service costs/)).toBeNull();
  expect(fixture.get).not.toHaveBeenCalled();
});

it('shows the ticket margin alongside net costs independently from the page of ledger entries', async () => {
  fixture.get.mockResolvedValueOnce({
    entries: [], hasMore: false,
    totals: [{ currency: 'KWD', revenue: '16.000', costs: '12.345', contribution: '3.655' }],
    bySource: [{ source: 'DESK', currency: 'KWD', labor: '12.345', revenue: '16.000',
      costs: '12.345', contribution: '3.655', marginPercent: '22.84' }],
    breakdown: [{ currency: 'KWD', marginPercent: '22.84', costLines: [{ category: 'LABOR', amount: '12.345' }] }],
  });
  mount();
  open();
  fireEvent.click(await screen.findByText('Reconcile by work source'));
  expect(screen.getByText('Desk / KWD')).toBeTruthy();
  expect(screen.getByText(/Labor 12.345/)).toBeTruthy();
  await screen.findByText('KWD · Direct margin 22.84%');
  expect(screen.getByText('Labor · KWD 12.345')).toBeTruthy();
});

it('keeps adjustments unavailable to read-only reviewers', async () => {
  fixture.permissions.delete('billing:manage');
  mount();
  open();
  await screen.findByText(/Needs both revenue and cost evidence/);
  expect(screen.queryByRole('button', { name: 'Reverse GL-77/1' })).toBeNull();
  expect(screen.queryByText('Record entry')).toBeNull();
});

it('retries the same posting after a lost response and requires an explicit reversal reason', async () => {
  fixture.post.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue({ id: 'receipt' });
  mount();
  open();
  await screen.findByText(/Needs both/);
  for (const [label, value] of [['Category', 'LABOR'], ['Currency', 'KWD'], ['Actual amount', '3.456'], ['Unique accounting line reference', 'GL-78/2']]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByText('Record entry'));
  fireEvent.click(await screen.findByText('Retry same posting'));
  await screen.findByText('Ledger entry confirmed.');
  expect(fixture.post.mock.calls[0]).toEqual(fixture.post.mock.calls[1]);
  expect(fixture.post.mock.calls[0][1]).toMatchObject({ requestId: expect.any(String), amount: '3.456', currency: 'KWD' });
  fireEvent.click(await screen.findByRole('button', { name: 'Reverse GL-77/1' }));
  fireEvent.change(screen.getByLabelText('Reason for reversal'), { target: { value: 'Incorrect labor code' } });
  fireEvent.click(screen.getByText('Confirm reversal'));
  await waitFor(() => expect(fixture.post.mock.calls[2][1]).toEqual({
    requestId: expect.any(String), reversalOfId: 'original', reason: 'Incorrect labor code',
  }));
});

it('ties a labor review to the posted amount and withholds self approval', async () => {
  const line = { id: 'posted', category: 'LABOR', sourceLine: 'GL-1', currency: 'KWD',
    amount: '12.345', actorId: 'author', createdAt: '2025-03-01T10:00:00.000Z' };
  fixture.get.mockResolvedValue({
    entries: [line, { ...line, id: 'own', sourceLine: 'GL-2', actorId: 'reviewer' }],
    totals: [], hasMore: false,
    allocations: [{ currency: 'KWD', reviewed: 0, lines: 2, overhead: null, afterOverhead: null }],
  });
  fixture.post.mockResolvedValue({ id: 'review-1' });
  mount();
  open();
  await screen.findByText(/Overhead unavailable/);
  expect(screen.queryByRole('button', { name: 'Review labor GL-2' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Review labor GL-1' }));
  for (const [label, value] of [['Unique timesheet line', 'TS-33'], ['Work date', '2025-03-01'],
    ['Worked minutes', '90'], ['Approved rate reference', 'PAY-1'], ['Hourly cost in KWD', '8.230'],
    ['Overhead policy reference', 'OH-3'], ['Overhead in basis points (1500 = 15%)', '1500']]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByText('Confirm labor review'));
  expect(fixture.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText(/I checked the approved shift/));
  fireEvent.click(screen.getByText('Confirm labor review'));
  await screen.findByText('Ledger entry confirmed.');
  expect(fixture.post.mock.calls[0][0]).toBe('/tickets/ticket-a/service-ledger/labor-reviews');
  expect(fixture.post.mock.calls[0][1]).toEqual({ entryId: 'posted', currency: 'KWD',
    shiftLine: 'TS-33', workDate: '2025-03-01', minutes: 90, rateReference: 'PAY-1', hourlyRate: '8.230',
    overheadPolicy: 'OH-3', overheadBps: 1500, verified: true });
});

it('renders the Arabic labor review while preserving currency codes and source references', async () => {
  fixture.get.mockResolvedValueOnce({
    entries: [{ id: 'posted', category: 'LABOR', sourceLine: 'GL-1', currency: 'KWD', amount: '12.345',
      actorId: 'author', createdAt: '2025-03-01T10:00:00.000Z' }],
    totals: [], hasMore: false,
  });
  render(<NavigationLocale.Provider value="ar"><QueryClientProvider client={new QueryClient()}>
    <ServiceLedger ticketId="ticket-a" userName={() => 'Alice'} />
  </QueryClientProvider></NavigationLocale.Provider>);
  fireEvent.click(screen.getByRole('button', { name: /عرض تكاليف الخدمة/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'مراجعة العمالة GL-1' }));
  expect(screen.getByText(/KWD 12.345/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'تأكيد مراجعة العمالة' })).toBeTruthy();
});

it('requires a verified Desk reference before recording service evidence', async () => {
  fixture.post.mockResolvedValueOnce({ id: 'authorization' }).mockResolvedValueOnce({ id: 'receipt' });
  mount();
  open();
  await screen.findByText(/Needs both/);
  fireEvent.click(screen.getByLabelText('Linked to a Desk case'));
  for (const [label, value] of [['Category', 'LABOR'], ['Currency', 'KWD'], ['Actual amount', '3.456'],
    ['Unique accounting line reference', 'GL-78/2'], ['Desk organization and case reference', 'ORG/C-42']]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByText('Record entry'));
  expect(fixture.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText(/I verified the case/));
  fireEvent.click(screen.getByText('Record entry'));
  await screen.findByText('Ledger entry confirmed.');
  expect(fixture.post.mock.calls[0][0]).toBe('/tickets/ticket-a/service-ledger/authorizations');
  expect(fixture.post.mock.calls[0][1]).toMatchObject({ verified: true, serviceCaseRef: 'ORG/C-42', sourceLine: 'DESK:GL-78/2' });
  expect(fixture.post.mock.calls[1][1]).toMatchObject({ workAuthorizationId: 'authorization', amount: '3.456' });
});

it('uses only the financial projection without ticket access and never renders write controls', async () => {
  fixture.permissions = new Set(['invoices:read', 'billing:read', 'billing:manage', 'tickets:update']);
  mount();
  open();
  await screen.findByText(/GL-77/);
  expect(fixture.get).toHaveBeenCalledWith('/tickets/ticket-a/service-contribution', expect.anything());
  expect(screen.queryByRole('button', { name: /Reverse|Post entry/ })).toBeNull();
});
