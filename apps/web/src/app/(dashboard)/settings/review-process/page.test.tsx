import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ReviewProcessPage from './page';

const access = vi.hoisted(() => ({ hasPermission: vi.fn((_key: string) => true), accessToken: 'test' }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: typeof access) => unknown) => select(access),
}));

afterEach(() => {
  cleanup();
  access.hasPermission.mockImplementation(() => true);
  vi.unstubAllGlobals();
});

function openQueue(row: Record<string, unknown>, status = 200) {
  const request = vi.fn(async (path: string, options?: RequestInit) => {
    if (options?.method === 'POST') return Response.json({ error: { message: 'Refused' } }, { status });
    return Response.json({ data: path.endsWith('/pending') ? [row] : [] });
  });
  vi.stubGlobal('fetch', request);
  render(<ReviewProcessPage />);
  fireEvent.click(screen.getByRole('tab', { name: 'Pending changes' }));
  return request;
}

it('shows only visible edits and hides approval, rejection and configuration on a restricted request', async () => {
  access.hasPermission.mockImplementation(key => key === 'settings:read');
  const request = openQueue({ id: 'r1', module: 'account', restricted: true, changes: { industry: 'Medical' } });
  await screen.findByText(/Some changes are restricted/);
  expect(screen.getByText(/Medical/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Approve change|Reject change/ })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: 'Configuration' }));
  expect(screen.queryByRole('button', { name: /Save config/ })).toBeNull();
  expect(request.mock.calls.some(([, opts]) => opts?.method === 'POST')).toBe(false);
});

it('shows a stale decision and rechecks access after a conflict', async () => {
  const request = openQueue({ id: 'r2', module: 'account', displayName: 'North',
    canApprove: true, canReject: true, changes: { name: 'North Clinic' } }, 412);
  fireEvent.click(await screen.findByRole('button', { name: 'Approve change' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/record changed/);
  expect(request).toHaveBeenCalledWith('/bff/crm/review/r2/approve', expect.objectContaining({ method: 'POST' }));
  await waitFor(() => expect(request.mock.calls.filter(([path]) => path.endsWith('/pending')).length).toBe(2));
});

it('allows rejection without allowing approval of an unversioned or self-authored edit', async () => {
  openQueue({ id: 'r3', module: 'contact', stale: true, own: true, canReject: true, changes: {} });
  expect(await screen.findByText(/Outdated request/)).toBeInTheDocument();
  expect(screen.getByText(/Another reviewer/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Approve change' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Reject change' })).toBeEnabled();
});

it('navigates past an empty filtered page without requiring access to hidden reviews', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(
    path.endsWith('/pending') ? { data: [], nextCursor: '5000.200' } :
      path.endsWith('?before=5000.200') ? { data: [{ id: 'r4', displayName: 'Older clinic', changes: {} }] } :
        { data: [] }
  )));
  render(<ReviewProcessPage />);
  fireEvent.click(screen.getByRole('tab', { name: 'Pending changes' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Older requests' }));
  expect(await screen.findByText('Older clinic')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Newer requests' }));
  expect(await screen.findByRole('button', { name: 'Older requests' })).toBeEnabled();
});
