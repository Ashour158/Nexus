import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { DealAccountLink, useDealHandoff } from './deal-handoff';

const api = vi.hoisted(() => ({ get: vi.fn(), read: true }));
vi.mock('@/lib/api-client', () => ({ apiClients: { accounts: { get: api.get } } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({
    tenantId: 'team', userId: 'rep', hasPermission: () => api.read,
  }),
}));

afterEach(() => {
  cleanup();
  api.read = true;
  api.get.mockReset();
});

function mount(children: React.ReactNode) {
  return render(<QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>);
}

function Transfer({ save }: { save: () => void }) {
  const { review, dialog } = useDealHandoff();
  return <>
    <button onClick={() => review({
      accountId: 'a', dealName: 'Renewal', ownerId: 'new', ownerName: 'Sam', onConfirm: save,
    })}>Transfer</button>
    {dialog}
  </>;
}

it('removes both company links for a record-level denial and shares the scope check', async () => {
  api.get.mockRejectedValue({ response: { status: 403 } });
  mount(<><DealAccountLink accountId="a" /><DealAccountLink accountId="a" preview /></>);
  expect(screen.queryByRole('link')).toBeNull();
  expect(await screen.findAllByText(/Ask your manager/)).toHaveLength(2);
  expect(screen.queryByRole('link')).toBeNull();
  expect(api.get).toHaveBeenCalledTimes(1);
});

it('skips the lookup entirely without account permission', () => {
  api.read = false;
  mount(<DealAccountLink accountId="a" />);
  expect(screen.getByText(/Account restricted/)).toBeVisible();
  expect(api.get).not.toHaveBeenCalled();
});

it('links an accessible account after verification', async () => {
  api.get.mockResolvedValue({ name: 'Atlas' });
  mount(<DealAccountLink accountId="a" />);
  expect(await screen.findByRole('link', { name: 'Atlas' })).toHaveAttribute('href', '/accounts/a');
});

it('distinguishes an unavailable service from an access denial', async () => {
  api.get.mockRejectedValue({ response: { status: 503 } });
  mount(<DealAccountLink accountId="a" />);
  expect(await screen.findByText('Account unavailable')).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
});

it('does not assume the recipient has the sender’s access and supports cancellation', async () => {
  const save = vi.fn();
  api.get.mockResolvedValue({ name: 'Atlas', ownerId: 'original' });
  mount(<Transfer save={save} />);
  fireEvent.click(screen.getByText('Transfer'));
  expect(await screen.findByText(/does not grant account access/)).toBeVisible();
  expect(screen.getByRole('link')).toHaveAttribute('href', '/accounts/a');
  fireEvent.click(screen.getByText('Cancel'));
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Transfer'));
  await screen.findByText(/does not grant account access/);
  fireEvent.click(screen.getByText('Transfer deal only'));
  expect(save).toHaveBeenCalledTimes(1);
});

it('allows a deal-only transfer without sharing a restricted account', async () => {
  const save = vi.fn();
  api.get.mockRejectedValue({ status: 403 });
  mount(<Transfer save={save} />);
  fireEvent.click(screen.getByText('Transfer'));
  expect(await screen.findByText(/does not grant account access/)).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByText('Transfer deal only'));
  expect(save).toHaveBeenCalledOnce();
});
