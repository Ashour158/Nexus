import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth.store';
import QuotesPage from './page';

const mock = vi.hoisted(() => ({ list:vi.fn(), archive:vi.fn(), users:vi.fn() }));
vi.mock('@/hooks/use-users', () => ({ useUsers: mock.users }));
vi.mock('@/hooks/use-quotes', () => ({
  useQuotes: mock.list, useArchivedQuotes: mock.archive,
  useDuplicateQuote: vi.fn(), useRestoreQuote: vi.fn(), useVoidQuote: vi.fn(),
}));
vi.mock('@/hooks/use-customer-labels', () => ({ useCustomerLabels: vi.fn() }));
vi.mock('@/components/finance/offer-followup', () => ({ useOfferSummaries: vi.fn() }));
vi.mock('@/components/layout/navigation-locale', () => ({ useWorkspaceLabel: () => (s:string) => s }));
vi.mock('@/components/crm/SavedViewsControl', () => ({ SavedViewsControl: () => null }));

const data = ['west','east'].map(id => ({id, firstName:'Noor', lastName:'Adel', email:id+'@example.test'}));
const owner = () => screen.getByLabelText('Filter by owner');
beforeEach(() => {
  sessionStorage.clear();
  Object.assign(useAuthStore.getState(), {
    roles:['FINANCE'], userId:'finance-viewer', tenantId:'company-a',
    hasPermission:(p:string) => p === 'quotes:read',
  });
  mock.users.mockReturnValue({data:{data}});
  mock.list.mockReturnValue({data:{data:[], total:52}});
  mock.archive.mockReturnValue({data:{data:[], total:0}});
});

it('filters by a named owner, resets paging and restores only within the same workspace and viewer', () => {
  const page = render(<QuotesPage />);
  expect(screen.getByRole('option', {name:/Noor Adel.*west@example.test/})).toHaveValue('west');
  expect(screen.getByRole('option', {name:/Noor Adel.*east@example.test/})).toHaveValue('east');
  fireEvent.click(screen.getByRole('button', {name:'Next'}));
  fireEvent.change(owner(), {target:{value:'east'}});
  expect(mock.list).toHaveBeenLastCalledWith(expect.objectContaining({ownerId:'east',page:1}));
  page.unmount();
  const refreshed = render(<QuotesPage />);
  expect(owner()).toHaveValue('east');
  expect(mock.list).toHaveBeenLastCalledWith(expect.objectContaining({ownerId:'east'}));
  fireEvent.click(screen.getByRole('button',{name:'Archived'}));
  expect(mock.archive).toHaveBeenLastCalledWith(expect.objectContaining({ownerId:'east'}),{enabled:true});
  refreshed.unmount();
  useAuthStore.getState().userId = 'other-viewer';
  const other = render(<QuotesPage />);
  expect(owner()).toHaveValue('');
  other.unmount();
  Object.assign(useAuthStore.getState(), {userId:'finance-viewer',tenantId:'company-b'});
  render(<QuotesPage />);
  expect(owner()).toHaveValue('');
});

it('distinguishes restricted same-name peers without email, and clears the selection permanently', () => {
  mock.users.mockReturnValue({data:{data:data.map(person => ({...person,email:undefined}))}});
  const page = render(<QuotesPage />);
  const labels = screen.getAllByRole('option',{name:/Noor Adel/}).map(o => o.textContent);
  expect(new Set(labels).size).toBe(2);
  fireEvent.change(owner(), {target:{value:'east'}});
  fireEvent.change(owner(), {target:{value:''}});
  page.unmount();
  render(<QuotesPage />);
  expect(owner()).toHaveValue('');
});

it('removes cached names after a directory denial and hides all filters after quote access is revoked', () => {
  const page = render(<QuotesPage />);
  fireEvent.change(owner(), {target:{value:'east'}});
  mock.users.mockReturnValue({data:{data}, isError:true,error:{status:403}});
  page.rerender(<QuotesPage />);
  expect(screen.queryAllByText(/Noor Adel/)).toHaveLength(0);
  expect(owner()).toHaveValue('east');
  mock.list.mockReturnValue({error:{response:{status:403}},isError:true});
  page.rerender(<QuotesPage />);
  expect(screen.queryByLabelText('Filter by owner')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('permission');
});
