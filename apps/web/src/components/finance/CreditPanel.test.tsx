import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditPanel } from './CreditPanel';

const api = vi.hoisted(() => ({
  get: vi.fn(), put: vi.fn(), post: vi.fn(), access: ['invoices:read'], userId: 'manager',
}));
vi.mock('@/lib/api-client', () => ({ apiClients: { finance: api } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({
    hasPermission: (key: string) => api.access.includes(key), tenantId: 't1', userId: api.userId,
  }),
}));

const renderPanel = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <CreditPanel initialAccountId="account1" />
  </QueryClientProvider>
);

describe('credit desk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.access = ['invoices:read', 'invoices:update', 'billing:credit'];
    api.userId = 'manager';
    api.get.mockImplementation(async (url: string) => url.endsWith('/holds') ? [{
      id: 'hold1', accountId: 'account1', requestedBy: 'rep', reason: 'CREDIT_LIMIT', status: 'OPEN',
      entityType: 'ORDER', createdAt: '2026-12-17T00:00:00Z',
      exposureSnapshot: { projectedExposure: '9100.001', creditLimit: '9000', currency: 'KWD' },
    }] : { updatedAt: 'now', currency: 'KWD', creditLimit: '9000', maxOverdueDays: 10, holdStatus: 'HOLD' });
    api.put.mockResolvedValue({});
    api.post.mockResolvedValue({});
  });

  it('shows the exact exposure but hides policy edits and decisions from invoice-only viewers', async () => {
    api.access = ['invoices:read', 'invoices:update'];
    renderPanel();
    expect(await screen.findByText('KWD 9100.001')).toBeVisible();
    expect(screen.queryByText('Record decision')).toBeNull();
    expect(screen.queryByText('Retry dispatch')).toBeNull();
    expect(screen.queryByText('Save policy')).toBeNull();
  });

  it('preserves decimal amounts and sends a reason and expiry for a temporary override', async () => {
    renderPanel();
    fireEvent.change(await screen.findByLabelText('Credit limit'), { target: { value: '9000.001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/invoices/credit/profiles/account1',
      expect.objectContaining({ creditLimit: '9000.001', currency: 'KWD', maxOverdueDays: 10 })));
    await screen.findByText('Credit record updated.');
    fireEvent.change(screen.getByLabelText('Decision'), { target: { value: 'APPROVED_OVERRIDE' } });
    fireEvent.change(screen.getByLabelText('Expires within 30 days'), { target: { value: '2027-01-04T15:00' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Authorized by controller' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record decision' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/invoices/credit/holds/hold1/resolve', {
      action: 'APPROVED_OVERRIDE', reason: 'Authorized by controller', overrideUntil: new Date('2027-01-04T15:00').toISOString(),
    }));
  });

  it('prevents self-approval and keeps a failed dispatch visible for retry', async () => {
    api.userId = 'rep';
    api.post.mockRejectedValueOnce(new Error('No policy'));
    renderPanel();
    expect(await screen.findByText('Another finance manager must review your request.')).toBeVisible();
    expect(screen.queryByText('Record decision')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry dispatch' }));
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry dispatch' })).toBeEnabled();
  });
});
