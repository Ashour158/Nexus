import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ModuleRecordsPage from './page';

const state = vi.hoisted(() => ({
  userId: 'rep', tenantId: 'company', roles: ['sales'], permissions: ['data:read'],
  isAdmin: () => false,
  hasPermission: (permission: string): boolean => state.permissions.includes(permission),
  error: false, retry: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useParams: () => ({ moduleApiName: 'claims' }) }));
vi.mock('@/stores/auth.store', () => ({ useAuthStore: (select: (s: typeof state) => unknown) => select(state) }));
vi.mock('@/components/layout/navigation-locale', () => ({ useWorkspaceLabel: () => (s: string) => s }));
vi.mock('./group-report', () => ({ GroupReport: () => null }));
vi.mock('./record-corrections', () => ({ RecordCorrections: () => null }));
vi.mock('@/components/export/ExportButton', () => ({ ExportButton: () => null }));
vi.mock('@/components/modules/dynamic-record-form', () => ({ DynamicRecordForm: () => null }));
vi.mock('@/hooks/use-confirm', () => ({ useConfirm: () => ({ ConfirmDialog: null }) }));
vi.mock('@/lib/toast', () => ({ notify: {} }));
vi.mock('@/hooks/use-custom-modules', () => ({
  useCustomModules: () => ({ data: [{ id: 'mod', apiName: 'claims', label: 'Claim', pluralLabel: 'Claims' }] }),
  useModuleFields: () => ({ data: ['Name', 'Town', 'Due', 'Account', 'Amount'].map(label => ({ id: label, apiName: label, label })) }),
  useModuleLayouts: () => ({ data: [] }),
  useModuleRecords: () => ({
    data: { data: [{ id: 'row', values: { Name: 'Claim A', Amount: 175 } }], total: 1 },
    isError: state.error, refetch: state.retry,
  }),
  useCreateRecord: () => ({}), useArchiveRecord: () => ({}),
  useDeleteRecord: () => ({}), useUpdateRecord: () => ({}),
}));
afterEach(() => {
  cleanup();
  localStorage.clear();
  state.error = false;
  state.permissions = ['data:read'];
});

it('lets a reader reorder fields without exposing write controls or stale records after revocation', () => {
  const view = render(<ModuleRecordsPage />);
  expect(screen.queryByText('175')).toBeNull();
  expect(screen.queryByRole('button', { name: /New claim/ })).toBeNull();
  fireEvent.click(screen.getByText('Columns'));
  fireEvent.click(screen.getByLabelText('Amount'));
  for (const label of ['Name', 'Town', 'Due', 'Account']) fireEvent.click(screen.getByLabelText(label));
  fireEvent.click(screen.getByText('Apply columns'));
  expect(screen.getByRole('link', { name: '175' })).toHaveAttribute('href', '/modules/claims/row');
  state.permissions = [];
  view.rerender(<ModuleRecordsPage />);
  expect(screen.getByRole('alert')).toHaveTextContent('Ask your administrator');
  expect(screen.queryByText('175')).toBeNull();
});

it('keeps cached rows hidden when a fetch fails and offers retry', () => {
  state.error = true;
  render(<ModuleRecordsPage />);
  expect(screen.queryByText('Claim A')).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  expect(state.retry).toHaveBeenCalledOnce();
});
