import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OutreachActions } from './OutreachActions';

const probe = vi.hoisted(() => ({ check: vi.fn(), detail: vi.fn() }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (fn: (s: object) => unknown) => fn({
    tenantId: 'workspace', userId: 'rep', roles: ['SALES_REP'],
    permissions: ['accounts:read:own'], hasPermission: () => true,
  }),
}));
vi.mock('@/lib/api-client', () => ({ api: { get: probe.check }, apiClients: { accounts: {get: probe.detail} } }));
vi.mock('@/hooks/use-contacts', () => ({ useContact: () => ({}) }));
vi.mock('@/hooks/use-leads', () => ({ useLead: () => ({}) }));
vi.mock('@/hooks/use-deals', () => ({ useDeal: () => ({}) }));
vi.mock('./call-button', () => ({ CallButton: ({defaultNumber}: {defaultNumber?: string}) => <span>{defaultNumber}</span> }));
vi.mock('./LogCallModal', () => ({ LogCallModal: () => null }));
vi.mock('@/components/communications/ComposeEmailButton', () => ({ ComposeEmailButton: () => null }));

function mount() {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}>
    <OutreachActions target={{accountId:'manager-account'}} />
  </QueryClientProvider>);
}

beforeEach(() => {
  probe.check.mockReset();
  probe.detail.mockReset().mockResolvedValue({ id:'manager-account', phone:'5550100' });
});
afterEach(cleanup);

it('does not request a private customer when a manager assigns a task to the rep', async () => {
  probe.check.mockResolvedValue({readable:false});
  mount();
  expect(await screen.findByText('Account unavailable in your scope')).toBeTruthy();
  expect(probe.check).toHaveBeenCalledWith('/accounts/manager-account/visibility', expect.anything());
  expect(probe.detail).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', {name:'Log Call'})).toBeNull();
});

it('retries an unavailable scope check before requesting customer contact details', async () => {
  probe.check.mockRejectedValueOnce({status:503}).mockResolvedValueOnce({readable:true});
  mount();
  fireEvent.click(await screen.findByRole('button', {name:'Retry account access'}));
  expect(await screen.findByText('5550100')).toBeTruthy();
  expect(probe.check).toHaveBeenCalledTimes(2);
  expect(probe.detail).toHaveBeenCalledTimes(1);
  expect(probe.detail).toHaveBeenCalledWith('/accounts/manager-account', expect.objectContaining({quietAccessDenied:true}));
});

it('recovers from a failed customer lookup without misreporting a permissions problem', async () => {
  probe.check.mockResolvedValue({readable:true});
  probe.detail.mockRejectedValueOnce({response:{status:503}});
  mount();
  fireEvent.click(await screen.findByRole('button', {name:'Retry account details'}));
  expect(await screen.findByText('5550100')).toBeTruthy();
  expect(probe.detail).toHaveBeenCalledTimes(2);
});

it.each([403,404])('keeps details private when the account becomes inaccessible after preflight (%i)', async status => {
  probe.check.mockResolvedValue({readable:true});
  probe.detail.mockRejectedValueOnce({response:{status}});
  mount();
  expect(await screen.findByText('Account unavailable in your scope')).toBeTruthy();
  expect(screen.queryByRole('button', {name:'Retry account details'})).toBeNull();
  expect(screen.queryByText('5550100')).toBeNull();
  expect(probe.detail).toHaveBeenCalledTimes(1);
});
