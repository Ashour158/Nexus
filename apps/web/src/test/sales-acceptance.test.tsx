import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { CookieConsent } from '@/components/consent/cookie-consent';
import { CONSENT_STORAGE_KEY } from '@/lib/consent';
import Reports from '@/app/(dashboard)/reports/page';
import Campaigns from '@/app/(dashboard)/campaigns/page';
import Journeys from '@/app/(dashboard)/campaigns/journeys/page';
import Products from '@/app/(dashboard)/products/page';
import Cadences from '@/app/(dashboard)/cadences/page';
import Funnel from '@/app/(dashboard)/analytics/funnel/page';
import { useAuthStore } from '@/stores/auth.store';
import { accessDenied } from '@/lib/access-denied';

vi.mock('next/navigation', () => ({ usePathname: () => '/portal/abc', useRouter: () => ({}) }));
vi.mock('@/hooks/use-users', () => ({ useUsers: () => ({ data: { data: [] } }) }));
vi.mock('@/hooks/use-campaigns', () => ({ useCampaigns: () => ({ data: [] }) }));
vi.mock('@/hooks/use-marketing', () => ({
  useJourneys: () => ({ data: [] }), useSegments: () => ({ data: [] }),
  usePreviewSegment: () => ({}), useCreateJourney: () => ({}), useJourneyEnrollments: () => ({}),
  useRefreshJourney: () => ({}), useLaunchJourney: () => ({}),
}));
vi.mock('@/lib/api-client', () => ({ apiClients: { workflow: { get: async () => [] } } }));

function show(page: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>
    <NavigationLocale.Provider value="ar">{page}</NavigationLocale.Provider>
  </QueryClientProvider>);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

it('keeps sales filters and results in Arabic without translating customer data', async () => {
  vi.spyOn(useAuthStore.getState(), 'hasPermission').mockImplementation(p => p !== 'analytics:read');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ performance: [{
    id: 'd', status: 'CLOSED WON', customer: 'North Labs', ownerName: 'Jana', ownerId: 'owner',
    customerSubtitle: 'Renewal', date: '2026-03-20', currency: 'EGP', dealValue: 1250,
  }] })));
  show(<Reports />);
  await screen.findByText('North Labs');
  expect(screen.getByRole('button', { name: 'إنشاء التقرير' })).toBeEnabled();
  expect(screen.getAllByText('مغلقة بنجاح').length).toBeGreaterThan(1);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'no-match' } });
  expect(screen.getByText('لا توجد سجلات لأداء المبيعات')).toBeInTheDocument();
});

it('shows Arabic campaign filters and empty state', () => {
  show(<Campaigns />);
  expect(screen.getByRole('combobox', { name: 'تصفية حسب نوع الحملة' })).toBeInTheDocument();
  expect(screen.getByText('لم يتم العثور على حملات')).toBeInTheDocument();
});

it('links missing prerequisites and restores the scoped journey draft', async () => {
  const view = show(<Journeys />);
  const links = screen.getAllByRole('link');
  expect(links.map(link => link.getAttribute('href'))).toEqual(['/campaigns/new', '/command-center', '/campaigns/segments']);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Spring showcase' } });
  links[0]!.addEventListener('click', e => e.preventDefault());
  fireEvent.click(links[0]!);
  view.unmount();
  show(<Journeys />);
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('Spring showcase'));
});

it('suppresses forbidden catalog, queues and funnel requests before mounting', () => {
  vi.spyOn(useAuthStore.getState(), 'hasPermission').mockReturnValue(false);
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  show(<><Products /><Cadences /><Funnel /></>);
  expect(screen.getAllByRole('alert')).toHaveLength(3);
  expect(screen.queryByRole('button')).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(accessDenied({ response: { status: 403 } })).toBe(true);
  expect(accessDenied({ status: 503 })).toBe(false);
});

it.each([['Accept all', 'accepted'], ['Reject non-essential', 'rejected']])(
  'keeps consent in document flow on the buyer page before %s', (name, choice) => {
    show(<CookieConsent />);
    expect(screen.getByRole('dialog')).not.toHaveClass('fixed');
    fireEvent.click(screen.getByRole('button', { name }));
    expect(localStorage.getItem(CONSENT_STORAGE_KEY)).toBe(choice);
    expect(screen.queryByRole('dialog')).toBeNull();
  },
);
