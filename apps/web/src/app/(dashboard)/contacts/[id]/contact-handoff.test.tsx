import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ContactDetailPage from './page';

const mocks = vi.hoisted(() => ({
  get: vi.fn(), patch: vi.fn(), ownerQuery: vi.fn(), canEdit: true,
  contact: {
    id: 'buyer', firstName: 'Private', lastName: 'Buyer', ownerId: 'first', tags: [], customFields: {},
    email: 'private@example.test', doNotEmail: true, gdprConsent: false,
    createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  },
}));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'buyer' }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/i18n/provider', () => ({ useI18n: () => ({ locale: 'en' }) }));
vi.mock('@/lib/api-client', () => ({ api: { patch: mocks.patch }, apiClients: { contacts: { get: mocks.get } } }));
vi.mock('@/lib/toast', () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({
    hasPermission: (permission: string) => permission === 'contacts:read' || (permission === 'contacts:update' && mocks.canEdit),
  }),
}));
vi.mock('@/hooks/use-users', () => ({ useUsers: mocks.ownerQuery }));
vi.mock('@/hooks/use-account-relations', () => ({ useRelatedAccounts: () => ({}) }));
vi.mock('@/hooks/use-activities', () => ({ useActivities: () => ({}), activityKeys: { all: ['activities'] } }));
vi.mock('@/hooks/use-realtime', () => ({ useRealtimeContact: () => {} }));
vi.mock('@/components/layout/record-tabs', () => ({ RecordTab: () => null }));
vi.mock('@/components/crm/call-transcripts', () => ({ CallTranscripts: () => null }));
vi.mock('@/components/crm/call-button', () => ({ CallButton: () => null }));
vi.mock('@/components/crm/FollowButton', () => ({ FollowButton: () => null }));
vi.mock('@/components/crm/DynamicRecordLayout', () => ({ DynamicRecordLayout: () => null }));
vi.mock('@/components/communications/ComposeEmailButton', () => ({ ComposeEmailButton: () => null }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canEdit = true;
  mocks.get.mockResolvedValue(mocks.contact);
  mocks.ownerQuery.mockReturnValue({ data: { data: [
    { id: 'first', firstName: 'Old', lastName: 'Owner', isActive: true },
    { id: 'legacy-owner', firstName: 'New', lastName: 'Owner', isActive: true },
    { id: 'off', firstName: 'Inactive', lastName: 'Person', isActive: false },
  ] } });
});

function openContact() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['contacts', 'list', {}], { total: 1, data: [mocks.contact] });
  client.setQueryData(['contacts', 'buyer', 'mail'], [{ subject: 'Confidential' }]);
  render(<QueryClientProvider client={client}><ContactDetailPage /></QueryClientProvider>);
  return client;
}

it('submits only the selected eligible owner with the reviewed contact revision', async () => {
  mocks.patch.mockResolvedValueOnce({ ...mocks.contact, ownerId: 'legacy-owner' });
  openContact();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Contact' }));
  expect(mocks.ownerQuery).toHaveBeenCalledWith({ limit: 200, forContact: true });
  expect(screen.queryByRole('option', { name: /Inactive Person/ })).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: 'Owner' }), { target: { value: 'legacy-owner' } });
  expect(screen.getByText(/may lose access/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Save and reassign' }));
  await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('/contacts/buyer', { ownerId: 'legacy-owner' },
    expect.objectContaining({ headers: { 'If-Match': JSON.stringify(mocks.contact.updatedAt) } })));
});

it('drops stale details, open edits and related cache entries when the former owner is denied', async () => {
  const client = openContact();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Contact' }));
  mocks.patch.mockRejectedValueOnce(Object.assign(new Error('private@example.test'), { response: { status: 403 } }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Contact access changed');
  expect(screen.getByRole('link', { name: 'Back to contacts' })).toHaveAttribute('href', '/contacts');
  expect(screen.queryByDisplayValue('Private')).toBeNull();
  expect(screen.queryByText('private@example.test')).toBeNull();
  expect(client.getQueryData(['contacts', 'detail', 'buyer'])).toBeUndefined();
  expect(client.getQueryData(['contacts', 'buyer', 'mail'])).toBeUndefined();
  expect(client.getQueryData(['contacts', 'list', {}])).toEqual({ total: 0, data: [] });
});

it('hides an open editor when the contact refresh loses sharing', async () => {
  const client = openContact();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Contact' }));
  mocks.get.mockRejectedValueOnce({ status: 403 });
  await client.invalidateQueries({ queryKey: ['contacts', 'detail', 'buyer'] });
  expect(await screen.findByRole('alert')).toHaveTextContent('Contact access changed');
  expect(screen.queryByDisplayValue('Private')).toBeNull();
  expect(mocks.get).toHaveBeenCalledTimes(2);
  expect(mocks.patch).not.toHaveBeenCalled();
});

it('keeps the handoff and eligible-owner lookup unavailable to a reader', async () => {
  mocks.canEdit = false;
  openContact();
  expect(await screen.findByRole('heading', { name: 'Private Buyer' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Edit Contact' })).toBeNull();
  expect(mocks.ownerQuery).not.toHaveBeenCalledWith(expect.objectContaining({ forContact: true }));
});
