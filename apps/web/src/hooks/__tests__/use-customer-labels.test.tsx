import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { CustomerLabel } from '@/components/finance/customer-label';
import { useCustomerLabels } from '../use-customer-labels';

const state = vi.hoisted(() => ({
  userId: 'finance', tenantId: 'one', roles: ['FINANCE'], permissions: ['accounts:read'],
  hasPermission(permission: string) { return this.permissions.includes(permission); },
}));
const get = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth.store', () => ({ useAuthStore: (fn: (s: typeof state) => unknown) => fn(state) }));
vi.mock('@/lib/api-client', () => ({ apiClients: { accounts: { get }, contacts: { get } } }));

function provider() {
  const client = new QueryClient();
  return function Wrapper({children}: {children: ReactNode}) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

beforeEach(() => {
  get.mockReset();
  state.userId = 'finance';
  state.tenantId = 'one';
  state.permissions = ['accounts:read'];
});

it('looks up the exact deduplicated page beyond the first 100 customers and omits malformed ids', async () => {
  get.mockResolvedValue([{ id: 'a500', name: 'Clinic' }, { id: 'outside', name: 'Other' }]);
  const { result } = renderHook(() => useCustomerLabels('accounts', ['a500', 'a500', null, '../unsafe']), {wrapper: provider()});
  await waitFor(() => expect(result.current.label('a500')).toBe('Clinic'));
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith('/accounts/reference-labels', expect.objectContaining({params: {ids: 'a500'}}));
  expect(result.current.label('outside')).toBeUndefined();
});

it('hides a previous label during user changes, revocation, and a failed refresh', async () => {
  get.mockResolvedValueOnce([{id:'a', name:'Private'}]).mockRejectedValueOnce({status:503});
  const {result, rerender} = renderHook(() => useCustomerLabels('accounts', ['a']), {wrapper: provider()});
  await waitFor(() => expect(result.current.label('a')).toBe('Private'));
  state.userId = 'new';
  rerender();
  expect(result.current.label('a')).toBeUndefined();
  await waitFor(() => expect(result.current.failed).toBe(true));
  state.permissions = [];
  rerender();
  expect(result.current.label('a')).toBeUndefined();
  expect(get).toHaveBeenCalledTimes(2);
});

it('never requests contacts without a grant or links an inaccessible contact', async () => {
  const {result} = renderHook(() => useCustomerLabels('contacts', ['c']), {wrapper:provider()});
  render(<CustomerLabel id="c" labels={result.current} collection="contacts" />);
  expect(get).not.toHaveBeenCalled();
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getByText('Unavailable in your scope')).toBeTruthy();
});

it('offers retry only for a failed lookup and links the recovered name', async () => {
  state.permissions = ['contacts:read'];
  get.mockRejectedValueOnce({status:503}).mockResolvedValueOnce([{id:'c', name:'Sales contact'}]);
  function Contact() {
    const labels = useCustomerLabels('contacts', ['c']);
    return <CustomerLabel id="c" labels={labels} collection="contacts" />;
  }
  render(<Contact />, {wrapper:provider()});
  expect(screen.getByText('Loading…')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', {name:'Retry contact name'}));
  expect((await screen.findByRole('link', {name:'Sales contact'})).getAttribute('href')).toBe('/contacts/c');
});
