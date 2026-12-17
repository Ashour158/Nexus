import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StakeholdersTab } from '@/app/(dashboard)/deals/[id]/StakeholdersTab';
import ContactPortal from '@/app/(dashboard)/contacts/[id]/portal/page';
import PortalSettings from '@/app/(dashboard)/portal/settings/page';
import Analytics from '@/app/(dashboard)/analytics/page';

const client = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: client, apiClients: { portal: client } }));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'c1' }), useRouter: () => ({}) }));
vi.mock('@/hooks/use-contacts', () => ({
  useContact: () => ({ data: { accountId: 'a', email: 'user@example.com' } }),
  useContacts: () => ({ data: { data: [{ id: 'c1', firstName: 'Ada', lastName: 'Lee' }] } }),
}));

function show(ui: React.ReactNode) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={cache}>{ui}</QueryClientProvider>);
}
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

it('adds, edits and removes a stakeholder, refreshing each time', async () => {
  const path = '/deals/d1/stakeholders';
  const item = { id: 's1', contact: { firstName: 'Ada', lastName: 'Lee' }, role: 'Champion', influence: 55 };
  client.get.mockResolvedValueOnce([]).mockResolvedValueOnce([item])
    .mockResolvedValueOnce([{ ...item, influence: 60 }]).mockResolvedValue([]);
  show(<StakeholdersTab dealId="d1" canUpdate />);
  fireEvent.click(await screen.findByText('Add stakeholder'));
  fireEvent.change(screen.getByLabelText('Contact'), { target: { value: 'c1' } });
  fireEvent.click(screen.getByText('Save stakeholder'));
  fireEvent.click(await screen.findByText('Edit'));
  expect(client.post).toHaveBeenCalledWith(path, expect.objectContaining({ contactId: 'c1' }));
  fireEvent.change(screen.getByLabelText(/Influence/), { target: { value: '60' } });
  fireEvent.click(screen.getByText('Save stakeholder'));
  await screen.findByText(/Influence 60/);
  expect(client.patch).toHaveBeenCalledWith(path + '/s1', expect.objectContaining({ influence: 60 }));
  vi.stubGlobal('confirm', () => true);
  fireEvent.click(await screen.findByText('Delete'));
  await screen.findByText('No stakeholders');
  expect(client.delete).toHaveBeenCalledWith(path + '/s1');
});

it('saves real portal branding fields', async () => {
  client.get.mockResolvedValue({ primaryColor: '#112233', companyName: 'Before' });
  client.patch.mockResolvedValue({ companyName: 'After' });
  show(<PortalSettings />);
  fireEvent.change(await screen.findByLabelText('Company name'), { target: { value: 'After' } });
  fireEvent.click(screen.getByText('Save settings'));
  await screen.findByText('Portal settings saved.');
  expect(client.patch).toHaveBeenCalledWith('/api/v1/portal/branding',
    { primaryColor: '#112233', companyName: 'After', logoUrl: null });
});

it('provisions and disables the linked contact only', async () => {
  client.get.mockResolvedValueOnce([]).mockResolvedValueOnce([
    { id: 'other', contactId: 'c2', status: 'ACTIVE' },
    { id: 'u', contactId: 'c1', status: 'ACTIVE' },
  ]).mockResolvedValue([]);
  client.post.mockResolvedValueOnce({ inviteToken: 'invite-once' });
  show(<ContactPortal />);
  fireEvent.click(await screen.findByText('Create invitation'));
  const link = await screen.findByDisplayValue(window.location.origin + '/customer#invite=invite-once');
  expect(link).toHaveAttribute('readonly');
  const disable = await screen.findByText('Disable portal login');
  expect(client.post).toHaveBeenCalledWith('/api/v1/portal/users/invite', { contactId: 'c1', accountId: 'a', email: 'user@example.com', name: '' });
  vi.stubGlobal('confirm', () => true);
  await waitFor(() => expect(disable).toBeEnabled());
  fireEvent.click(disable);
  await screen.findByText('Create invitation');
  expect(link).not.toBeInTheDocument();
  expect(client.delete).toHaveBeenCalledWith('/api/v1/portal/users/u');
});

it('paginates analytics, filters from page one and links to the actual deal', async () => {
  const performance = Array.from({ length: 11 }, (_, i) => ({
    id: String(i), customer: 'Buyer ' + i, customerSubtitle: 'Test', ownerName: 'Lee',
    dealValue: 1, status: 'CLOSED WON', date: '2026-01-01',
  }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ performance }) }));
  show(<Analytics />);
  fireEvent.click(await screen.findByText('Next'));
  expect(screen.getByTitle('View deal')).toHaveAttribute('href', '/deals/10');
  fireEvent.change(screen.getByPlaceholderText('Search performance...'), { target: { value: 'Buyer 0' } });
  expect(screen.getByTitle('View deal')).toHaveAttribute('href', '/deals/0');
  expect(screen.getByText('Next')).toBeDisabled();
});
