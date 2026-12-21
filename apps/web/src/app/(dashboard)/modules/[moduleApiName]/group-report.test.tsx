import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { CustomField } from '@/hooks/use-custom-modules';
import { GroupReport } from './group-report';

const role=vi.hoisted(()=>({export:false}));
vi.mock('@/stores/auth.store',()=>({ useAuthStore:()=>({
  accessToken:'test',tenantId:'t',userId:'u',permissions:['data:read','analytics:read'],
  hasPermission:(name:string)=>name!=='analytics:export' || role.export,
}) }));
afterEach(()=>{cleanup(); vi.unstubAllGlobals();});

it('selects a group using the current session and keeps export hidden without the grant',async()=>{
  const read=vi.fn(async()=>Response.json({data:{asOf:'2026-12-01T00:00:00Z',rows:[{zone:'East',count:8}]}}));
  vi.stubGlobal('fetch',read);
  render(<QueryClientProvider client={new QueryClient()}>
    <GroupReport moduleId="claims" fields={[{id:'z',apiName:'zone',label:'Zone',type:'TEXT'} as CustomField]}/>
  </QueryClientProvider>);
  fireEvent.click(screen.getByText('Group active records'));
  fireEvent.change(screen.getByRole('combobox'),{target:{value:'zone'}});
  expect(await screen.findByText('East')).toBeInTheDocument();
  expect(screen.getByText('8')).toBeInTheDocument();
  expect(read).toHaveBeenCalledWith(expect.stringContaining('/claims?field=zone&format=json'),
    expect.objectContaining({headers:{authorization:'Bearer test','x-tenant-id':'t'}}));
  expect(screen.queryByText('Download current CSV')).not.toBeInTheDocument();
});
