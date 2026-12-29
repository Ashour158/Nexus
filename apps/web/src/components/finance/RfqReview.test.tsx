import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RfqReview } from './RfqReview';

const mocks = vi.hoisted(() => ({ post: vi.fn(), canEdit: true }));
vi.mock('@/lib/api-client', () => ({ apiClients: { finance: { post: mocks.post } } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (state: { hasPermission: (p: string) => boolean }) => unknown) =>
    selector({ hasPermission: p => p === 'quotes:update' && mocks.canEdit }),
}));

function mount(status = 'REVIEWING') {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  render(<QueryClientProvider client={client}>
    <RfqReview rfq={{ id: 'request', tenantId: 'tenant', status, currency: 'USD', ownerId: 'employee',
      title: 'Network equipment', rfqNumber: 'RFQ-5', createdAt: '', updatedAt: '' }}/>
  </QueryClientProvider>);
  return invalidate;
}

beforeEach(() => { mocks.post.mockReset(); mocks.canEdit = true; });

it('requires a cancellation reason and refreshes the register', async () => {
  const invalidate = mount();
  fireEvent.click(screen.getByText('Cancel request'));
  expect(screen.getByText('Confirm cancellation')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Cancellation reason'), { target: { value: '  Withdrawn by buyer ' } });
  fireEvent.click(screen.getByText('Confirm cancellation'));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/rfqs/request/cancel', { reason: 'Withdrawn by buyer' }));
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['rfqs'] });
});

it('marks reviewed requests ready without discarding a supplier note', async () => {
  mount();
  const ready = screen.getByText('Mark ready without supplier response');
  fireEvent.change(screen.getByLabelText('Review note'), { target: { value: 'Confirmed' } });
  expect(ready).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Review note'), { target: { value: '' } });
  fireEvent.click(ready);
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/rfqs/request/ready', {}));
});

it.each([['REVIEWING', false], ['CONVERTED', true], ['CANCELLED', true]] as const)(
  'hides restricted transitions for %s when edit grant is %s', (status, canEdit) => {
    mocks.canEdit = canEdit;
    mount(status);
    expect(screen.queryByText('Cancel request')).toBeNull();
    expect(screen.queryByText('Mark ready without supplier response')).toBeNull();
  });
