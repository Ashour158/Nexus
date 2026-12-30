import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Page from './page';

const fixture = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), write: false, roles: ['SUPER_ADMIN'] }));
vi.mock('@/lib/api-client', () => ({ apiClients: { customModules: fixture, crm:fixture, finance:fixture } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: Object.assign((select: (state: object) => unknown) => select({
    roles: fixture.roles, tenantId: 'tenant', hasPermission: (grant: string) => grant === 'settings:read' || fixture.write,
  }),{getState:()=>({tenantId:'tenant'})}),
}));

function page() {
  render(<QueryClientProvider client={new QueryClient()}><Page /></QueryClientProvider>);
}

afterEach(() => { cleanup(); vi.resetAllMocks(); fixture.write = false; fixture.roles = ['SUPER_ADMIN']; });

it('previews legacy account patterns without granting write controls', async () => {
  fixture.get.mockResolvedValue([{ id: 'rule', name: 'Legacy', pattern: 'X{SEQ:3}', prefix: 'X',
    separator: '', sequenceScope: 'YEAR', resetPolicy: 'YEARLY', isActive: true }]);
  fixture.post.mockResolvedValue({ previewCode: 'X001' });
  page();
  fireEvent.click(await screen.findByText('Preview saved rule'));
  expect(await screen.findByText(/X001/)).toBeTruthy();
  expect(screen.queryByText('Save changes')).toBeNull();
  expect(fixture.post).toHaveBeenCalledWith('/coding-rules/rule/preview', { sampleInputs: {} });
});

it('creates only ACCOUNT rules without sending any tenant override', async () => {
  fixture.get.mockImplementation(async (path:string) => path.endsWith('/records') ? {rows:[], more:false} : []);
  fixture.write = true;
  page();
  const save = await screen.findByText('Create rule');
  fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: '  ' } });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'References' } });
  fireEvent.click(save);
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0][0]).toBe('/coding-rules');
  expect(fixture.post.mock.calls[0][1]).toMatchObject({
    name: 'References', entityType: 'ACCOUNT', pattern: '{PREFIX}{SEQ:6}', isManualOverrideAllowed: true,
  });
  expect(fixture.post.mock.calls[0][1]).not.toHaveProperty('tenantId');
});

it('shows source links and archives a filing without mutating its source', async () => {
  fixture.write = true;
  fixture.get.mockImplementation(async (path:string) => path.endsWith('/records') ? {rows:[{
    id:'record', entityId:'deal-1', code:'DEAL-012', allocatedAt:'2026-11-10T10:00:00Z',
  }], more:false} : []);
  page();
  fireEvent.change(screen.getByLabelText('Module'), {target:{value:'DEAL'}});
  expect(await screen.findByText('DEAL-012')).toHaveAttribute('href','/deals/deal-1');
  fireEvent.click(screen.getByText('Archive'));
  await waitFor(()=>expect(fixture.patch).toHaveBeenCalledWith('/coding-rules/register/records/record',{archive:true}));
});

it('does not give ordinary settings administrators a numbering editor', async () => {
  fixture.roles = ['ADMIN'];
  fixture.write = true;
  fixture.get.mockImplementation(async(path:string)=>path.endsWith('/records')?{rows:[{
    id:'filing',entityId:'acct',code:'A-001',allocatedAt:'2026-01-01T00:00:00Z',
  }],more:false}:[]);
  page();
  expect(await screen.findByText('A-001')).toHaveAttribute('href','/accounts/acct');
  expect(screen.queryByText('Archive')).toBeNull();
  expect(screen.queryByText('Compare records')).toBeNull();
  expect(screen.queryByText('Check references')).toBeNull();
  expect(await screen.findByText('No numbering rule configured.')).toBeTruthy();
  expect(screen.queryByText('Create rule')).toBeNull();
});

it('resumes a failed group without moving past the cursor', async()=>{
  fixture.write=true;
  fixture.get.mockImplementation(async (url:string)=>url.endsWith('/records')?{rows:[],more:false}:[]);
  fixture.post.mockResolvedValueOnce({checked:10,after:'a10'}).mockRejectedValueOnce(new Error('paused'))
    .mockResolvedValueOnce({checked:2,after:null});
  page();
  fireEvent.click(await screen.findByText('Check references'));
  fireEvent.click(await screen.findByText('Check next group'));
  fireEvent.click(await screen.findByText('Retry group'));
  expect(await screen.findByText(/12 checked/)).toBeInTheDocument();
  expect(fixture.post).toHaveBeenLastCalledWith('/settings/reference-repair',{entityType:'ACCOUNT',after:'a10'});
});

it('requires an explicit review and fills only verified account codes',async()=>{
  fixture.write=true;
  fixture.get.mockImplementation(async (url:string)=>url.endsWith('/records')?{rows:[],more:false}:[]);
  const entry={id:'a',code:'ACC-1',updatedAt:'2026-12-01T00:00:00.000Z'};
  fixture.post.mockResolvedValueOnce({entries:[
    {...entry,name:'Pilot buyer'}, {...entry,id:'b',code:null,reason:'conflict',name:'Conflict'},
  ]}).mockResolvedValueOnce({applied:1});
  page();
  fireEvent.click(await screen.findByText('Review missing codes'));
  expect(await screen.findByText('Pilot buyer')).toBeInTheDocument();
  expect(screen.getByText('Code already used')).toBeInTheDocument();
  expect(fixture.post).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Fill reviewed codes (1)'));
  expect(await screen.findByText('Account codes filled: 1')).toBeInTheDocument();
  expect(fixture.post).toHaveBeenLastCalledWith('/accounts/code-recovery',{action:'apply',entries:[entry]});
  expect(screen.queryByText('Fill reviewed codes (1)')).toBeNull();
});

it('shows the Super Admin a paginated, read-only comparison and never assumes an unsupported response is clean',async()=>{
  fixture.write=true;
  let request=0;
  fixture.get.mockImplementation(async (url:string,args?:{params:Record<string,string>})=>{
    if (url.endsWith('/records')) return {rows:[],more:false};
    if (args?.params.inspect==='filings') {
      request++;
      if (request===1) return {enabled:true};
      if (!args.params.after) return {entries:[
        {entityId:'one',source:'active',code:'A-1',status:'changed',sourceCode:'B-7'},
        {entityId:'other',source:'held',code:null,status:'missing'},
      ],after:'other'};
      return {entries:[{entityId:'last',source:'active',code:null,status:'missing'}],after:null};
    }
    return [];
  });
  page();
  fireEvent.click(await screen.findByText('Compare records'));
  expect(await screen.findByText(/Comparison unavailable/)).toBeTruthy();
  fireEvent.click(screen.getByText('Compare records'));
  expect(await screen.findByText('B-7')).toHaveAttribute('href','/accounts/one');
  expect(screen.getByText('On hold · No filing reference')).toBeTruthy();
  fireEvent.click(await screen.findByText('Compare next group'));
  expect(await screen.findByText(/3 reviewed · 1 missing reference · 1 on hold or archived · 1 difference/)).toBeTruthy();
  expect(fixture.post).not.toHaveBeenCalled();
  expect(fixture.patch).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Module'),{target:{value:'FINANCE_SUBSCRIPTION'}});
  expect(screen.queryByText(/3 reviewed/)).toBeNull();
  fireEvent.click(await screen.findByText('Compare records'));
  await waitFor(()=>expect(fixture.get).toHaveBeenCalledWith('/settings/reference-repair',{
    params:{entityType:'FINANCE_SUBSCRIPTION',inspect:'filings',after:undefined},
  }));
  expect(screen.queryByRole('link',{name:'B-7'})).toBeNull();
});

it('requires a visible date when resetting and sends the selected UTC cadence',async()=>{
  fixture.get.mockImplementation(async (url:string)=>url.endsWith('/records')?{rows:[],more:false}:[]);
  fixture.write=true;
  page();
  const save=await screen.findByText('Create rule');
  fireEvent.change(screen.getByLabelText('Reset sequence (UTC)'),{target:{value:'DAILY'}});
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Format'),{target:{value:'{PREFIX}{YYYY}{MM}{DD}{SEQ:6}'}});
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await waitFor(()=>expect(fixture.post).toHaveBeenCalledWith('/coding-rules',expect.objectContaining({
    resetPolicy:'DAILY',pattern:'{PREFIX}{YYYY}{MM}{DD}{SEQ:6}',
  })));
});
