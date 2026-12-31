import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth.store';
import AdminRolesPage from './page';
import RolesPage from '../../roles/page';

vi.unmock('@/stores/auth.store');
const auth = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClients: { auth } }));

const catalog = ['roles:read', 'roles:create', 'roles:update', 'roles:delete', 'users:manage_roles'];
const roles = [
  { id: 'viewer', name: 'Catalog viewer', permissions: [], withinAuthority: true },
  { id: 'admin', name: 'ADMIN', permissions: ['roles:*'], isSystem: true, withinAuthority: false },
  { id: 'owner', name: 'Owner', permissions: ['users:manage_roles'], withinAuthority: false },
];
function open(permissions: string[], Page = AdminRolesPage) {
  useAuthStore.setState({ tenantId: 't', userId: 'u', roles: ['Custom'], permissions });
  auth.get.mockImplementation(async (path: string) => path === '/roles'
    ? { data: roles, total: roles.length, page: 1 }
    : { permissions: catalog, grantablePermissions: permissions, builtInRolePermissions: {} });
  const client = new QueryClient({defaultOptions: { queries: {retry: false} }});
  render(<QueryClientProvider client={client}><Page /></QueryClientProvider>);
  return client;
}

afterEach(() => {
  vi.clearAllMocks();
  useAuthStore.getState().clearSession();
});

it('shows the actual catalog to a reader and removes it after a refused refresh', async () => {
  const client = open(['roles:read']);
  await screen.findByRole('button', {name: 'Catalog viewer'});
  for (const grant of catalog) expect(screen.getByLabelText(grant.replace(':', ' '))).toBeDisabled();
  expect(screen.queryByLabelText('roles manage_roles')).toBeNull();
  expect(screen.queryByRole('button', {name: 'Create custom role'})).toBeNull();
  expect(screen.queryByTitle('Delete role')).toBeNull();
  expect(screen.getByRole('button', {name: 'Save permissions'})).toBeDisabled();
  auth.get.mockRejectedValue({response: {status: 403}});
  await client.refetchQueries();
  expect(await screen.findByRole('alert')).toHaveTextContent('Role permissions unavailable');
  expect(screen.queryByText('Catalog viewer')).toBeNull();
  client.clear();
});

it('allows editing only an in-scope custom role with individually delegable grants', async () => {
  const client = open(['roles:read', 'roles:update']);
  await screen.findByRole('button', {name: 'Catalog viewer'});
  expect(screen.getByLabelText('roles create')).toBeDisabled();
  expect(screen.getByLabelText('roles delete')).toBeDisabled();
  fireEvent.click(screen.getByLabelText('roles read'));
  fireEvent.click(screen.getByRole('button', {name: 'Save permissions'}));
  await waitFor(() => expect(auth.patch).toHaveBeenCalledWith('/roles/viewer', {permissions: ['roles:read']}));
  await screen.findByText('Saved');
  for (const name of [/ADMIN/, /Owner/]) {
    fireEvent.click(screen.getByRole('button', {name}));
    expect(screen.getByLabelText('roles read')).toBeDisabled();
    expect(screen.getByRole('button', {name: 'Save permissions'})).toBeDisabled();
  }
  expect(auth.patch).toHaveBeenCalledTimes(1);
  client.clear();
});

it('also guards the alternate role editor and clears results on a session change', async () => {
  const client = open(['roles:read'], RolesPage);
  await screen.findByText('Catalog viewer');
  expect(screen.queryByRole('button', {name: /Create Role/})).toBeNull();
  for (const action of screen.getAllByRole('button', {name: /Edit|Delete/})) expect(action).toBeDisabled();
  act(() => useAuthStore.setState({permissions: ['users:manage_roles']}));
  expect(screen.queryByText('Catalog viewer')).toBeNull();
  expect(screen.getByRole('alert')).toBeVisible();
  client.clear();
});
