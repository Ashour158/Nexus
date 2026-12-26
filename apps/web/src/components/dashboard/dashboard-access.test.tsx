import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth.store';
import Sales from '@/app/(dashboard)/page';
import Executive from '@/app/(dashboard)/dashboard/executive/page';

vi.unmock('@/stores/auth.store');
const hooks = vi.hoisted(() => ({
  deals: vi.fn(() => ({})),
  activities: vi.fn(() => ({})),
  onboarding: vi.fn(() => null),
}));
vi.mock('@/hooks/use-deals', () => ({ useDeals: hooks.deals }));
vi.mock('@/hooks/use-activities', () => ({ useActivities: hooks.activities }));
vi.mock('@/hooks/use-users', () => ({ useUsers: () => ({}) }));
vi.mock('@/hooks/use-accounts', () => ({ useAccounts: () => ({}) }));
vi.mock('@/hooks/use-pipelines', () => ({ usePipelines: () => ({}) }));
vi.mock('@/components/onboarding/onboarding-checklist', () => ({ OnboardingChecklist: hooks.onboarding }));
vi.mock('@/components/layout/builder-links', () => ({ BuilderLinks: () => null }));
vi.mock('@/components/layout/navigation-locale', () => ({ useWorkspaceLabel: () => (label: string) => label }));
vi.mock('@/components/dashboard/team-overview', () => ({ TeamOverview: () => null }));
vi.mock('@/components/dashboard/my-day', () => ({ MyDay: ({ deals }: {deals:{name:string}[]}) => <p>Agenda {deals.map(d => d.name).join()}</p> }));
vi.mock('@/i18n/provider', () => ({ useT: () => (_key: string, _params: unknown, fallback: string) => fallback }));

const initial = useAuthStore.getState();
afterEach(() => {
  cleanup();
  useAuthStore.setState(initial);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('keeps both sales dashboards from loading sales data for a marketing-only member', () => {
  useAuthStore.setState({roles:['MARKETING'],permissions:['campaigns:read']});
  render(<><Sales /><Executive /></>);
  expect(screen.getAllByText(/have access to this page/)).toHaveLength(2);
  expect(hooks.deals).not.toHaveBeenCalled();
  expect(hooks.activities).not.toHaveBeenCalled();
  expect(hooks.onboarding).not.toHaveBeenCalled();
});

it.each(['isError', 'isPlaceholderData'])('withholds cached deals from My Day on %s', async flag => {
  useAuthStore.setState({tenantId:'tenant', userId:'viewer', roles:['SELLER'],permissions:['deals:read:own','activities:read:own']});
  hooks.deals.mockReturnValue({ [flag]:true, data: { data:[{name:'Restricted'}] } });
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><Sales /></QueryClientProvider>);
  expect(await screen.findByText(/Agenda/)).not.toHaveTextContent('Restricted');
  hooks.deals.mockReturnValue({});
});

it('loads scoped deals without activity or setup dependencies for finance', () => {
  useAuthStore.setState({tenantId:'tenant', userId:'viewer', roles:['FINANCE'],permissions:['deals:read:own']});
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><Sales /></QueryClientProvider>);
  expect(hooks.deals).toHaveBeenCalled();
  expect(hooks.activities).toHaveBeenCalledWith(expect.anything(), {enabled:false});
  expect(screen.queryByText('My day')).toBeNull();
  expect(screen.queryByText('Recent activity')).toBeNull();
  expect(hooks.onboarding).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
