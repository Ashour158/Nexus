import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { BulkWorkButton } from './BulkWorkButton';

const calls = vi.hoisted(() => ({ archive: vi.fn(), ticket: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClients: { activities: { delete: calls.archive }, tickets: { patch: calls.ticket } } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: { hasPermission: () => boolean }) => boolean) => select({ hasPermission: () => true }),
}));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

function open(module: 'tickets' | 'activities') {
  const rows = [{ id: 'a', subject: 'Review', updatedAt: '2026-12-18T12:00:00.000Z' }, { id: 'b', subject: 'Follow up' }];
  const ui = render(<QueryClientProvider client={new QueryClient()}><BulkWorkButton module={module} rows={rows} /></QueryClientProvider>);
  const dialog = ui.container.querySelector('dialog')!;
  dialog.showModal = () => dialog.setAttribute('open', '');
  fireEvent.click(screen.getByRole('button', { name: 'Bulk edit' }));
  fireEvent.click(screen.getByLabelText('Select this page (2)'));
}

it('requires archive confirmation and shows each unresolved activity', async () => {
  calls.archive.mockResolvedValueOnce({ id: 'a', deleted: true }).mockRejectedValueOnce({ response: { status: 423 } });
  open('activities');
  fireEvent.change(screen.getByLabelText('Bulk action'), { target: { value: 'archive' } });
  expect(screen.getByRole('button', { name: 'Apply to 2' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Archive the 2 selected records'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Apply to 2' })); });
  expect(calls.archive.mock.calls).toEqual([
    ['/activities/a', { headers: { 'If-Match': '"2026-12-18T12:00:00.000Z"' } }],
    ['/activities/b', undefined],
  ]);
  expect(screen.getByRole('status')).toHaveTextContent('1 of 2 changes confirmed');
  expect(screen.getByRole('status')).toHaveTextContent('Follow up · Record locked');
});

it('uses ticket priority values and offers no archive option', async () => {
  calls.ticket.mockImplementation(async (path: string) => ({ id: path.slice(-1), priority: 'MEDIUM' }));
  open('tickets');
  expect(screen.queryByRole('option', { name: 'Archive' })).toBeNull();
  fireEvent.change(screen.getByLabelText('Bulk action'), { target: { value: 'MEDIUM' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Apply to 2' })); });
  expect(calls.ticket).toHaveBeenCalledWith('/tickets/a', { priority: 'MEDIUM' }, undefined);
  expect(screen.getByRole('status')).toHaveTextContent('2 of 2 changes confirmed');
});
