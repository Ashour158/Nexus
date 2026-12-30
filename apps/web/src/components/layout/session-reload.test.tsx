import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, render, screen} from '@testing-library/react';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {ServiceWorkspace} from './service-workspace';
import {PersonalProgress} from '../dashboard/personal-progress';
import Profile from '@/app/(dashboard)/settings/profile/page';

vi.mock('@/stores/auth.store',()=>({
  useAuthStore:(select:(value:unknown)=>unknown)=>select({
    userId:'u',tenantId:'t',roles:['SALES_REP'],permissions:['deals:read'],accessToken:null
  })
}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

it('loads profile, Desk invitation and quota from a cookie session after hard reload',async()=>{
  const call=vi.fn(async (url:string,init:RequestInit)=>{
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
    const data=url==='/api/auth/profile/me'?{id:'u',firstName:'Test',lastName:'Person',email:'test@example.test',profile:null}:
      url==='/api/service-workspace'?{status:'pending'}:
      {asOf:'2026-12-01',period:'2026-12',actual:50,quota:100,baseCurrency:'USD',quotaCurrency:'USD',attainment:50,weighted:10};
    return Response.json({success:true,data});
  });
  vi.stubGlobal('fetch',call);
  render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
    <Profile/><ServiceWorkspace/><PersonalProgress/>
  </QueryClientProvider>);
  expect(await screen.findByText('My Profile')).toBeTruthy();
  expect(await screen.findByText('Accept Desk invitation')).toBeTruthy();
  expect(await screen.findByText('50%')).toBeTruthy();
  expect(call).toHaveBeenCalledTimes(3);
});
