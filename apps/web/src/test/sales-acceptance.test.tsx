import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { CookieConsent } from '@/components/consent/cookie-consent';
import { CONSENT_STORAGE_KEY } from '@/lib/consent';
import Reports from '@/app/(dashboard)/reports/page';
import CampaignDetail from '@/app/(dashboard)/campaigns/[id]/page';
import Segments from '@/app/(dashboard)/campaigns/segments/page';
import Attribution from '@/app/(dashboard)/campaigns/attribution/page';
import SalesReports from '@/app/(dashboard)/reports/sales/page';
import Campaigns from '@/app/(dashboard)/campaigns/page';
import Journeys from '@/app/(dashboard)/campaigns/journeys/page';
import Products from '@/app/(dashboard)/products/page';
import Cadences from '@/app/(dashboard)/cadences/page';
import Funnel from '@/app/(dashboard)/analytics/funnel/page';
import { useAuthStore } from '@/stores/auth.store';
import { accessDenied } from '@/lib/access-denied';

vi.mock('next/navigation', () => ({ useParams: () => ({id:'campaign-1'}), usePathname: () => '/portal/abc', useRouter: () => ({}) }));
vi.mock('@/hooks/use-users', () => ({ useUsers: () => ({ data: { data: [] } }) }));
vi.mock('@/hooks/use-campaigns', () => ({
  useCampaigns: () => ({ data: [] }),
  useCampaign: () => ({ data: { name: 'North Labs', type: 'EMAIL', status: 'DRAFT', createdAt:'2026-10-12' } }),
  useUpdateCampaign: () => ({}), useChangeCampaignStatus: () => ({}),
  useSendCampaign: () => ({}), useDeleteCampaign: () => ({}),
}));
const testPicker = vi.hoisted(() => ({
  saved: [] as Record<string,string>[], enabled: false,
  read: async (prefix:string, page:number) => testPicker.enabled
    ? Array.from({length:101},(_,i)=>({id:prefix+(i+1),name:prefix+' '+(i+1)})).slice((page-1)*100,page*100)
    : [],
}));
vi.mock('@/hooks/use-marketing', () => ({
  useAttributionSummary: () => ({ data: [] }), useCampaignAttribution: () => ({}),
  useCreateSegment: () => ({}), useEvaluateSegment: () => ({}), useSegmentMembers: () => ({}),
  useJourneys: () => ({ data: testPicker.saved }), useSegments: () => ({ data: testPicker.enabled ?
    [{id:'group',module:'CONTACT',name:'Qualified households',status:'ACTIVE'}] : [] }),
  usePreviewSegment: () => ({reset:vi.fn()}), useCreateJourney: () => ({mutate:(payload:Record<string,string>)=>testPicker.saved.push({...payload,id:'j',status:'DRAFT'})}), useJourneyEnrollments: () => ({}),
  useRefreshJourney: () => ({}), useLaunchJourney: () => ({}),
}));
vi.mock('@/lib/api-client', () => ({ apiClients: { campaigns: { get: (_:string, q:{params:{page:number}})=>testPicker.read('Newsletter',q.params.page) },
  workflow: { get: (_:string, q:{params:{page:number}})=>testPicker.read('Welcome',q.params.page) } } }));

function show(page: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>
    <NavigationLocale.Provider value="ar">{page}</NavigationLocale.Provider>
  </QueryClientProvider>);
}

afterEach(() => {
  testPicker.enabled=false;
  testPicker.saved=[];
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

it('searches both second pages and renders the intended saved audience and workflow after remount', async () => {
  testPicker.enabled=true;
  const mount=()=>render(<QueryClientProvider client={new QueryClient()}><NavigationLocale.Provider value="en"><Journeys /></NavigationLocale.Provider></QueryClientProvider>);
  const first=mount();
  fireEvent.change(screen.getByRole('textbox'),{target:{value:'Launch preview'}});
  for(const [label,value] of [['Campaign','Newsletter101'],['Active workflow journey','Welcome101']] as const) {
    fireEvent.change(await screen.findByRole('searchbox',{name:'Search '+label}),{target:{value:'101'}});
    fireEvent.change(screen.getByRole('combobox',{name:label}),{target:{value}});
  }
  fireEvent.change(screen.getByRole('combobox',{name:'Audience segment'}),{target:{value:'group'}});
  fireEvent.click(screen.getByRole('button',{name:'Create journey'}));
  expect(testPicker.saved).toEqual([expect.objectContaining({campaignId:'Newsletter101',workflowJourneyId:'Welcome101',segmentId:'group'})]);
  first.unmount();
  mount();
  await screen.findByText(/Newsletter 101 .* Welcome 101 .* Qualified households/);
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


it('localizes editable campaign controls without translating campaign names', () => {
  show(<CampaignDetail />);
  expect(screen.getByText('North Labs')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'تعديل المسودة' }));
  expect(screen.getByRole('button', { name: 'حفظ المسودة' })).toBeInTheDocument();
  expect(screen.getByLabelText('اسم الحملة')).toHaveValue('North Labs');
});

it('localizes empty segments and attribution with usable controls', () => {
  const view = show(<Segments />);
  expect(screen.getByText('لا توجد شرائح بعد')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'إضافة شرط' }));
  expect(screen.getAllByRole('button', { name: 'إزالة الشرط' })).toHaveLength(2);
  view.unmount();
  show(<Attribution />);
  expect(screen.getByText('لا توجد حملات بعد')).toBeInTheDocument();
  expect(screen.getByText('اختر حملة')).toBeInTheDocument();
});

it('distinguishes Arabic access denials from report outages', async () => {
  vi.spyOn(useAuthStore.getState(), 'hasPermission').mockReturnValue(false);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status:403})));
  const view = show(<Reports />);
  await screen.findByText(/لا يتيح دورك عرض هذا التقرير/);
  expect(screen.queryByText('إعادة المحاولة')).toBeNull();
  view.unmount();
  vi.mocked(fetch).mockClear();
  show(<SalesReports />);
  expect(fetch).not.toHaveBeenCalled();
  await screen.findByText(/اطلب من المسؤول منحك صلاحية قراءة هذا التقرير/);
  expect(screen.queryByText('إعادة المحاولة')).toBeNull();
});
