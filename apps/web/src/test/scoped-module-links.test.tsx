import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import OrgChart from '@/app/(dashboard)/org-chart/page';
import Enroll from '@/app/(dashboard)/cadences/[id]/enroll/page';
import { useModuleRecord } from '@/hooks/use-custom-modules';

const { allowed, get } = vi.hoisted(() => ({ allowed: new Set<string>(), get: vi.fn() }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({
    userId:'rep', tenantId:'pilot', roles:['REP'], permissions:[...allowed],
    hasPermission: (permission: string) => allowed.has(permission),
  }),
}));
vi.mock('next/navigation', () => ({useParams: () => ({id:'cad1'}), useRouter: () => ({})}));
vi.mock('@/lib/api-client', () => ({
  apiClients: { auth:{get}, cadence:{get}, customModules:{get}, leads:{get}, contacts:{get} },
}));

afterEach(() => { cleanup(); get.mockReset(); allowed.clear(); });

function mount(page: React.ReactNode) {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  return render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
}

it('avoids directory and enrollment calls on unauthorized deep links', () => {
  allowed.add('users:read');
  allowed.add('workflows:update');
  mount(<><OrgChart /><Enroll /></>);
  expect(screen.getByText(/requires directory access/i)).toBeTruthy();
  expect(screen.getByText(/only administrators/i)).toBeTruthy();
  expect(get).not.toHaveBeenCalled();
});

it('supports reporting managers with team-wide grants', async () => {
  allowed.add('reports:read:team');
  allowed.add('deals:read:team');
  get.mockResolvedValueOnce([]);
  mount(<OrgChart />);
  await waitFor(() => expect(get).toHaveBeenCalledWith('/org-chart'));
});

it('loads only candidates matching the saved cadence target', async () => {
  for (const p of ['settings:read','settings:update','leads:read']) allowed.add(p);
  get.mockResolvedValueOnce({id:'cad1',name:'Outbound',objectType:'LEAD',isActive:true})
    .mockResolvedValueOnce({data:[]});
  mount(<Enroll />);
  await screen.findByText('No leads found.');
  expect(get.mock.calls.map(call => call[0])).toEqual(['/cadences/cad1','/leads']);
});

it('looks up the exact visible record, never substitutes a different one', async () => {
  function RecordName() {
    const { data } = useModuleRecord('repairs','r1');
    return <p>{data === null ? 'Unavailable' : data?.id}</p>;
  }
  get.mockResolvedValueOnce({data:[{id:'r2'}]});
  mount(<RecordName />);
  await screen.findByText('Unavailable');
  expect(get).toHaveBeenCalledWith('/custom-modules/repairs/records', {
    params:{ view:'register', recordId:'r1', pageSize:1 },
  });
});
