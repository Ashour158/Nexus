import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CustomField } from '@/hooks/use-custom-modules';
import { ColumnViews } from './column-views';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClients: { customModules: api } }));
const fields = Array.from({ length: 40 }, (_, i) => ({ id: 'f' + i, label: 'Field ' + i } as CustomField));
const view = { id: 'v1', name: 'Open invoices', shared: true, version: 12, fieldIds: ['f39', 'removed', 'f3'] };
const props = { moduleId: 'mod', fields, columns: [fields[39]!, fields[3]!], apply: vi.fn(), close: vi.fn() };
const path = '/custom-modules/mod/column-views';

afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('uses a saved view from another device in order, excluding fields removed since saving', async () => {
  api.get.mockResolvedValue({ canShare: false, views: [view] });
  render(<ColumnViews {...props} />);
  await screen.findByText(view.name);
  expect(screen.getByText('Unavailable columns omitted.')).toBeVisible();
  expect(screen.queryByText('Delete')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(screen.getByText('Use view'));
  expect(props.apply).toHaveBeenCalledWith(['f39', 'f3']);
  expect(props.close).toHaveBeenCalledOnce();
});

it('saves only column IDs, refreshes the list, and confirms a versioned deletion', async () => {
  api.get.mockResolvedValueOnce({ canShare: true, views: [] }).mockResolvedValue({ canShare: true, views: [view] });
  render(<ColumnViews {...props} />);
  fireEvent.change(await screen.findByLabelText('View name'), { target: { value: view.name } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByText('Save view'));
  await screen.findByText(view.name);
  expect(api.post).toHaveBeenCalledWith(path, { name: view.name, shared: true, fieldIds: ['f39', 'f3'] });
  fireEvent.click(screen.getByText('Delete'));
  expect(api.delete).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Confirm deletion'));
  await waitFor(() => expect(api.delete).toHaveBeenCalledWith(path + '/v1', { params: { version: 12 } }));
  await screen.findByText('View deleted');
});

it('reports write conflicts and hides the old library if access is revoked', async () => {
  api.get.mockResolvedValueOnce({ canShare: true, views: [view] }).mockRejectedValue(Error('revoked'));
  api.patch.mockRejectedValue({ response: { status: 409 } });
  render(<ColumnViews {...props} />);
  fireEvent.click(await screen.findByText('Replace with current columns'));
  fireEvent.click(screen.getByText('Confirm replacement'));
  await screen.findByRole('alert');
  expect(api.patch).toHaveBeenCalledWith(path + '/v1', { version: 12, fieldIds: ['f39','f3'] });
  expect(screen.getByText(/Check for an existing/)).toBeVisible();
  expect(screen.queryByText(view.name)).toBeNull();
});
