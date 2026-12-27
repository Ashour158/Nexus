import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth.store';
import ApprovalsPage from './page';

const mock = vi.hoisted(() => ({ get: vi.fn(), directory: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClients: { workflow: {get: mock.get} } }));
vi.mock('@/hooks/use-users', () => ({ useUsers: mock.directory }));
vi.mock('@/components/approvals/PolicyAdmin', () => ({ PolicyAdmin: () => null }));
vi.mock('@/components/approvals/ApprovalDetailDrawer', () => ({ ApprovalDetailDrawer: () => <p>Review details</p> }));

const members = ['north', 'south'].map(id => ({
  id, firstName:'Nora', lastName:'Salem', email: id+'@example.test', directoryLabel:'Sales',
}));
const data = members.map(({id}) => ({
  id, module:'Quote', requestedBy:id, currentStep:0, status:'PENDING', createdAt:'2026-12-27',
  data:{quoteNumber:'Q-'+id},
}));

beforeEach(() => {
  Object.assign(useAuthStore.getState(), {
    roles:['MANAGER'], hasPermission:(p:string) => ['approvals:read','approvals:decide'].includes(p),
  });
  mock.directory.mockReturnValue({data:{data: members}});
  mock.get.mockResolvedValue({data, total:data.length, page:1});
});

function openQueue() {
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><ApprovalsPage /></QueryClientProvider>);
  return client;
}

it('finds the actual requester names and narrows two matching names by the displayed identity', async () => {
  openQueue();
  const label = await screen.findByText(/Nora Salem.*south@example.test/);
  const search = (value:string | null) => fireEvent.change(screen.getByPlaceholderText('Search approvals...'), {target:{value}});
  search('nora salem');
  expect(screen.getAllByRole('button', {name:'Review'})).toHaveLength(2);
  search(label.textContent);
  expect(screen.getAllByRole('button', {name:'Review'})).toHaveLength(1);
  expect(within(screen.getByRole('table')).getByText('Q-south')).toBeVisible();
  search('Nora Salem \u00b7 Sales \u00b7 north@example.test');
  expect(within(screen.getByRole('table')).getByText('Q-north')).toBeVisible();
});

it('hides cached approvals and an open review when the server revokes queue access', async () => {
  const client = openQueue();
  const buttons = await screen.findAllByRole('button', {name:'Review'});
  fireEvent.click(buttons[0]!);
  expect(screen.getByText('Review details')).toBeVisible();
  mock.get.mockRejectedValue({response:{status:403}});
  await client.refetchQueries();
  await waitFor(() => expect(screen.queryByText('Review details')).toBeNull());
  expect(screen.queryAllByText(/Nora Salem/)).toHaveLength(0);
  expect(screen.queryAllByText('Q-south')).toHaveLength(0);
  expect(screen.queryAllByRole('button', {name:'Review'})).toHaveLength(0);
});
