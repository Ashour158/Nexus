import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { BulkActionBar } from './BulkActionBar';

const access = vi.hoisted(() => ({ accessToken: 'test', roles: ['SALES_MANAGER'], hasPermission: (key:string) => ['deals:update','contacts:update'].includes(key) }));
vi.mock('@/stores/auth.store', () => ({useAuthStore: (select: (s:typeof access) => unknown) => select(access)}));
const notify = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/toast', () => ({ notify }));
vi.mock('@/components/cadences/EnrollInCadence', () => ({ EnrollInCadence: () => null }));

afterEach(() => {
  access.roles = ['SALES_MANAGER'];
  cleanup();
  vi.unstubAllGlobals();
});

it('counts unchanged transfers as successful without overstating writes', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    success: true, data: { results: { deals: 1 }, unchanged: { deals: 1 }, skipped: [] },
  })));
  render(<QueryClientProvider client={new QueryClient()}>
    <BulkActionBar entityType="deal" selectedIds={['one','two']} onClear={vi.fn()} queryKey={['deals']}
      ownerOptions={[{ id: 'rep', name: 'Sam' }]} />
  </QueryClientProvider>);
  expect(screen.queryByText('Remove')).toBeNull();
  fireEvent.click(screen.getByText('Reassign'));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'rep' } });
  fireEvent.click(screen.getByText('Apply'));
  await waitFor(() => expect(notify.success).toHaveBeenCalledWith('1 changed, 1 unchanged (already assigned)'));
  expect(notify.error).not.toHaveBeenCalled();
});

it('allows only managers and admins to reassign contacts using the authenticated bulk endpoint', async () => {
  access.roles = ['SALES_REP'];
  const request = vi.fn().mockResolvedValue(Response.json({
    success: true, data: { results: { contacts: 1 }, skipped: [] },
  }));
  vi.stubGlobal('fetch', request);
  const client = new QueryClient();
  const bar = () => <QueryClientProvider client={client}>
    <BulkActionBar entityType="contact" selectedIds={['one']} onClear={vi.fn()} queryKey={['contacts']}
      ownerOptions={[{ id: 'rep', name: 'Sam' }]} />
  </QueryClientProvider>;
  const view = render(bar());
  expect(screen.queryByText('Reassign')).toBeNull();
  access.roles = ['manager'];
  view.rerender(bar());
  fireEvent.click(screen.getByText('Reassign'));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'rep' } });
  fireEvent.click(screen.getByText('Apply'));
  await waitFor(() => expect(request).toHaveBeenCalledWith('/api/crm/bulk/reassign', expect.objectContaining({
    method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer test' }),
    body: JSON.stringify({ entityType: 'contact', ids: ['one'], toUserId: 'rep' })
  })));
});
