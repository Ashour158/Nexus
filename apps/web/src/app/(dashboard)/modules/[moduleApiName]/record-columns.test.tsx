import { fireEvent, render, screen, cleanup, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CustomField } from '@/hooks/use-custom-modules';
import { useRecordColumns, resolveColumns } from './record-columns';

const session = vi.hoisted(() => ({ tenantId: 'a', userId: 'u' }));
vi.mock('@/stores/auth.store', () => ({ useAuthStore: (select: (s: typeof session) => unknown) => select(session) }));
vi.mock('@/components/layout/navigation-locale', () => ({ useWorkspaceLabel: () => (s: string) => s }));

const catalog = ['Name', 'Due', 'City', 'Region', 'Balance'].map((label, i) =>
  ({ label, id: String(i), apiName: label.toLowerCase() } as CustomField));
function List({ moduleId = 'm', fields = catalog }: { moduleId?: string; fields?: CustomField[] }) {
  const { picker, columns } = useRecordColumns(moduleId, fields);
  return <>{picker}<table><thead><tr>{columns.map(field => <th key={field.id}>{field.label}</th>)}</tr></thead></table></>;
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  Object.assign(session, { tenantId: 'a', userId: 'u' });
});
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const headers = () => screen.getAllByRole('columnheader').map(h => h.textContent);

it('shows a fifth column, saves order, restores after reload, cancels edits and resets', () => {
  const view = render(<List />);
  expect(headers()).toEqual(['Name', 'Due', 'City', 'Region']);
  click('Columns');
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'bala' } });
  fireEvent.click(dialog.getByLabelText('Balance'));
  click('Move Balance up');
  click('Apply columns');
  expect(headers()).toEqual(['Name', 'Due', 'City', 'Balance', 'Region']);
  view.unmount();
  render(<List />);
  click('Columns');
  fireEvent.click(screen.getByLabelText('Name'));
  click('Cancel');
  expect(headers()).toEqual(['Name', 'Due', 'City', 'Balance', 'Region']);
  click('Columns');
  click('Reset to default');
  expect(headers()).toHaveLength(4);
  expect(localStorage.length).toBe(0);
});

it('isolates users, tenants and modules, and excludes revoked fields immediately', () => {
  const view = render(<List />);
  click('Columns');
  click('Select all columns');
  for (const { label } of catalog.slice(0, 4)) fireEvent.click(screen.getByLabelText(label));
  expect(screen.getByLabelText('Balance')).toBeDisabled();
  click('Apply columns');
  expect(headers()).toEqual(['Balance']);
  session.userId = 'other';
  view.rerender(<List />);
  expect(headers()).not.toContain('Balance');
  session.userId = 'u';
  session.tenantId = 'other';
  view.rerender(<List />);
  expect(headers()).not.toContain('Balance');
  session.tenantId = 'a';
  view.rerender(<List moduleId="other" />);
  expect(headers()).not.toContain('Balance');
  view.rerender(<List />);
  expect(headers()).toEqual(['Balance']);
  click('Columns');
  view.rerender(<List fields={catalog.slice(0, 2)} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(headers()).toEqual(['Name', 'Due']);
});

it('ignores stale, malformed or duplicate preferences and never stores field values', () => {
  expect(resolveColumns(catalog, ['2', '2', 'absent', {}, '0'])).toEqual([catalog[2], catalog[0]]);
  expect(resolveColumns(catalog, { id: '2' })).toEqual(catalog.slice(0, 4));
  vi.spyOn(Storage.prototype, 'getItem').mockReturnValue('not JSON');
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  render(<List />);
  click('Columns');
  click('Select all columns');
  click('Apply columns');
  expect(headers()).toHaveLength(5);
  expect(write).toHaveBeenCalledWith(expect.any(String), JSON.stringify(['0', '1', '2', '3', '4']));
  expect(screen.getByRole('status')).toHaveTextContent('Browser storage is unavailable');
});
