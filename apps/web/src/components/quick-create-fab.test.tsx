import { useAuthStore } from '@/stores/auth.store';
import { useLeadReceipt } from '@/hooks/use-leads';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TasksPage from '@/app/(dashboard)/tasks/page';
import ActivitiesPage from '@/app/(dashboard)/activities/page';
import ContractsPage from '@/app/(dashboard)/contracts/page';
import { QuickCreateFab } from './quick-create-fab';
import { CommandPalette } from './layout/command-palette';

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', async importOriginal => ({
  ...await importOriginal<typeof import('next/navigation')>(),
  useRouter: () => ({ push }),
}));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  apiClients: { accounts: api, leads: api, contacts: api, deals: api, activities: api, auth: api, finance: api },
}));
vi.mock('@/hooks/use-saved-searches', () => ({
  useRecentSearches: () => ({}), useSavedSearches: () => ({}),
  useCreateSavedSearch: () => ({}), useDeleteSavedSearch: () => ({}),
}));
vi.mock('@/hooks/use-pipelines', () => ({
  usePipelines: () => ({ data: [{ id: 'p1', name: 'Sales', currency: 'EUR' }, { id: 'p2', name: 'Renewals', currency: 'CAD' }] }),
  useStages: (id: string) => ({ data: [{ id: id + '-stage', name: id === 'p1' ? 'Qualified' : 'Review' }] }),
}));

beforeEach(() => {
  api.get.mockImplementation(async (path: string, options?: { params: { search?: string; ids?: string } }) => {
    switch (path) {
      case '/accounts': return { data: options?.params.search === 'South'
        ? [{ id: 'acct-s', name: 'South Ltd' }] : [{ id: 'acct-n', name: 'North Ltd' }] };
      case '/accounts/reference-labels': return options?.params.ids === 'acct-s'
        ? [{ id: 'acct-s', name: 'South Ltd' }] : [];
      case '/users': return { data: [{ id: 'rep', firstName: 'Ann', lastName: 'Jain' }] };
      case '/users/old': return { id: 'old', firstName: 'James', lastName: 'Jones' };
      case '/contacts': return { data: options?.params.search === 'Jordan'
        ? [{ id: 'c2', firstName: 'Elin', lastName: 'Jordan' }] : [{ id: 'c1', firstName: 'Sam', lastName: 'Lee' }] };
      case '/leads': return { data: [{ id: 'l1', firstName: 'Ali', lastName: 'Amir' }] };
      case '/deals': return { data: [{ id: 'd1', name: 'Expansion', amount: 12, currency: 'USD' }] };
      case '/contracts': return { data: [{ id: 'contract', name: 'Maintenance', status: 'EXPIRED', totalValue: '50',
        currency: 'USD', accountId: 'acct-s', ownerId: 'old' }] };
      default: return { data: [] };
    }
  });
  api.post.mockResolvedValue({ id: 'created' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function mount(element: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}
function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}
function open(name: string) {
  mount(<QuickCreateFab />);
  click('New record');
  click(name);
}
function fill(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
async function choose(label: string, option: string, search?: string) {
  const input = screen.getByRole('combobox', { name: label });
  fireEvent.focus(input);
  if (search) fireEvent.change(input, { target: { value: search } });
  fireEvent.mouseDown(await screen.findByRole('option', { name: new RegExp(option) }));
}

describe('Quick capture', () => {
  it('retains entered lead data after an error and retries with the real name', async () => {
    api.post.mockRejectedValueOnce(new Error('Try again'));
    open('New Lead');
    fill('First name', 'Amna');
    fill('Last name', 'Adel');
    fill(/Email/, 'aa@example.org');
    fill(/Company/, 'South Ltd');
    click('Create');
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again');
    click('Create');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.post).toHaveBeenLastCalledWith('/leads', expect.objectContaining({
      firstName: 'Amna', lastName: 'Adel', email: 'aa@example.org', ownerId: 'test-user', company: 'South Ltd',
    }));
  });

  it('routes a seller to the desk with a receipt when another owner receives a lead', async () => {
    vi.spyOn(useAuthStore.getState(), 'isAdmin').mockReturnValue(false);
    api.post.mockResolvedValueOnce({ id: 'lead-1', ownerId: 'other-rep', assignmentReason: 'North territory' });
    function Receipt() {
      const { receipt } = useLeadReceipt();
      return <p>{receipt}</p>;
    }
    mount(<><QuickCreateFab /><Receipt /></>);
    click('New record');
    click('New Lead');
    fill('First name', 'Mona');
    fill('Last name', 'Ali');
    fill('Country', 'EG');
    fill('City', 'Cairo');
    click('Create');
    await waitFor(() => expect(push).toHaveBeenCalledWith('/leads'));
    expect(api.post).toHaveBeenCalledWith('/leads', expect.objectContaining({
      assignmentMode: 'auto', country: 'EG', city: 'Cairo',
    }));
    expect(await screen.findByText(/Owner · other-rep · North territory · First touch deadline not configured/)).toBeVisible();
  });

  it('preserves quick account creation with an editable currency', async () => {
    open('New Account');
    fill('Account name', 'West');
    fill('Currency', 'eur');
    click('Create');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/accounts', expect.objectContaining({
      name: 'West', currency: 'EUR', ownerId: 'test-user',
    })));
  });

  it('requires a real account for contacts and searches outside the first page', async () => {
    open('New Contact');
    fill('First name', 'John');
    fill('Last name', 'Doe');
    expect(screen.queryByLabelText('Stage')).toBeNull();
    click('Create');
    expect(api.post).not.toHaveBeenCalled();
    await choose('Account', 'South Ltd', 'South');
    click('Create');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/contacts', expect.objectContaining({
      firstName: 'John', lastName: 'Doe', accountId: 'acct-s',
    })));
  });

  it('clears an obsolete stage and submits the selected currency, contact and amount', async () => {
    open('New Deal');
    fill('Deal name', 'Renewal');
    await choose('Account', 'North Ltd');
    await choose('Contact (optional)', 'Sam Lee');
    await choose('Pipeline', 'Sales');
    await choose('Stage', 'Qualified');
    await choose('Pipeline', 'Renewals');
    expect(screen.getByRole('combobox', { name: 'Stage' })).toHaveValue('');
    await choose('Stage', 'Review');
    fill('Amount (CAD)', '1245.95');
    fill('Expected close date', '2028-10-15');
    click('Create');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/deals', expect.objectContaining({
      accountId: 'acct-n', pipelineId: 'p2', stageId: 'p2-stage', amount: 1245.95,
      expectedCloseDate: '2028-10-15T00:00:00.000Z', currency: 'CAD', contactIds: ['c1'],
    })));
  });

  it('launches a task by keyboard and resets the association when the type changes', async () => {
    mount(<CommandPalette open onClose={vi.fn()} />);
    const search = screen.getByRole('textbox', { name: 'Search Nexus' });
    fireEvent.change(search, { target: { value: 'new task' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    fill('Subject', 'Check pricing');
    await choose('Deal', 'Expansion');
    fill(/Related to/, 'leadId');
    expect(screen.getByRole('combobox', { name: 'Lead' })).toHaveValue('');
    await choose('Lead', 'Ali Amir');
    click('Create');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/activities', expect.objectContaining({
      type: 'TASK', leadId: 'l1', subject: 'Check pricing', ownerId: 'test-user',
    })));
    expect(api.post.mock.calls[0]?.[1]).not.toHaveProperty('dealId');
  });

  it('opens the real call form from the palette and saves a linked call', async () => {
    const fetchCall = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { id: 'a1' } }) });
    vi.stubGlobal('fetch', fetchCall);
    mount(<CommandPalette open onClose={vi.fn()} />);
    click('Log Call');
    expect(screen.getByRole('button', { name: 'Log Call' })).toBeDisabled();
    const contact = screen.getByRole('combobox', { name: 'Contact' });
    fireEvent.change(contact, { target: { value: 'Elin Jordan' } });
    await screen.findByRole('option', { name: 'Elin Jordan' });
    fireEvent.keyDown(contact, { key: 'Enter' });
    click('Log Call');
    await waitFor(() => expect(fetchCall).toHaveBeenCalledWith('/api/crm/activities/call',
      expect.objectContaining({ body: expect.stringContaining('"contactId":"c2"') })));
  });
});

describe('Registers', () => {
  it('starts with my tasks and requests team tasks only on opt-in', async () => {
    mount(<TasksPage />);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/activities', {
      params: expect.objectContaining({ ownerId: 'test-user', type: 'TASK' }),
    }));
    fireEvent.click(screen.getByLabelText('All team tasks'));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/activities', {
      params: expect.objectContaining({ ownerId: undefined, type: 'TASK' }),
    }));
    click('Add Task');
    fireEvent.change(screen.getByPlaceholderText('Call back the prospect'), { target: { value: 'Follow up' } });
    await choose('Deal', 'Expansion');
    click('Create task');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/activities', expect.objectContaining({
      dealId: 'd1', type: 'TASK', subject: 'Follow up', ownerId: 'test-user',
    }), { headers: { 'Idempotency-Key': expect.stringMatching(/^[a-f0-9-]{36}$/) } }));
  });

  it('offers related record search in the activity register', async () => {
    mount(<ActivitiesPage />);
    fireEvent.click(screen.getAllByRole('button', { name: 'New activity' })[0]);
    fireEvent.change(screen.getByPlaceholderText('Follow up with client'), { target: { value: 'Discuss proposal' } });
    fill(/Related to/, 'accountId');
    await choose('Account', 'North Ltd');
    click('Create activity');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/activities', expect.objectContaining({
      accountId: 'acct-n', type: 'CALL', subject: 'Discuss proposal',
    })));
  });

  it('resolves contract names even off page and creates with selected account and owner', async () => {
    mount(<ContractsPage />);
    expect(await screen.findByText('South Ltd')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith('/accounts/reference-labels', expect.objectContaining({ params: { ids: 'acct-s' } }));
    expect(await screen.findByText('James Jones')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Title'), { target: { value: 'New agreement' } });
    await choose('Account', 'North Ltd');
    await choose('Owner', 'Ann Jain');
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('Value'), { target: { value: '1500.25' } });
    click('Create');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/contracts', expect.objectContaining({
      totalValue: 1500.25,
      accountId: 'acct-n', ownerId: 'rep',
    })));
  });
});
