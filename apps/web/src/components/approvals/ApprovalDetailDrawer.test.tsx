import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ApprovalDetailDrawer } from './ApprovalDetailDrawer';

vi.mock('@/hooks/use-users', () => ({ useUsers: () => ({}) }));
vi.mock('@/hooks/use-customer-labels', () => ({ useCustomerLabels: () => ({ label: () => '' }) }));
vi.mock('@/components/layout/navigation-locale', () => ({ useWorkspaceLabel: () => (value: string) => value }));
vi.mock('@/hooks/use-approvals', () => ({
  useApproveRequest: () => ({}), useRejectRequest: () => ({}),
  useCancelRequest: () => ({}), useDelegateRequest: () => ({}),
  useApprovalRequest: () => ({ data: {
    module: 'quote.discount_request', status: 'PENDING', currentStep: 0,
    data: { quoteVersion: 1, customerName: 'Customer', currency: 'KWD', subtotal: '303.000',
      amount: 272.7, amountExact: '272.700', discountAmount: '30.300',
      taxAmount: '27.270', total: '299.970',
      reviewLines: [{ name: 'Part', quantity: '1', unitPrice: '272.7', total: '272.7' }] },
  } }),
}));

it('displays the exact requested amount, discount, tax and gross total sent by Finance', () => {
  render(<ApprovalDetailDrawer requestId="review" onClose={vi.fn()} currentUserId="reviewer" isAdmin={false} />);
  expect(screen.getByText('Requested net before tax').parentElement).toHaveTextContent('272.700');
  expect(screen.getByText('Discount').parentElement).toHaveTextContent('30.300');
  expect(screen.getByText('Tax').parentElement).toHaveTextContent('27.270');
  expect(screen.getByText('Total').parentElement).toHaveTextContent('299.970');
});
