import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { BulkActionBar } from './BulkActionBar';

const access = vi.hoisted(() => ({ accessToken: 'test', hasPermission: (key:string) => key === 'deals:update' }));
vi.mock('@/stores/auth.store', () => ({useAuthStore: (select: (s:typeof access) => unknown) => select(access)}));
const notify = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/toast', () => ({ notify }));
vi.mock('@/components/cadences/EnrollInCadence', () => ({ EnrollInCadence: () => null }));

afterEach(() => {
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
