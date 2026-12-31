import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CustomerAccountPicker } from './CustomerAccountPicker';

vi.mock('@/lib/api-client', () => ({ apiClients: {} }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ userId: 'owner', hasPermission: () => true }),
}));
vi.mock('@/hooks/use-accounts', () => ({
  useCreateAccount: () => ({}),
  useAccounts: () => ({ data: { data: [
    { id: 'acme26', name: 'Imported' },
    { id: '../other', name: 'Invalid' },
    { id: 'closed', name: 'Closed', status: 'INACTIVE' },
  ] } }),
}));
afterEach(cleanup);
it('allows linked legacy accounts only for lookup without relaxing contact creation', () => {
  const picker = (lookupOnly: boolean) =>
    <CustomerAccountPicker kind="ORGANIZATION" selected="" lookupOnly={lookupOnly} onPick={vi.fn()} />;
  const view = render(picker(true));
  expect(screen.getByText('Imported')).toBeTruthy();
  expect(screen.queryByText('Invalid')).toBeNull();
  expect(screen.queryByText('Closed')).toBeNull();
  view.rerender(picker(false));
  expect(screen.queryByText('Imported')).toBeNull();
});
