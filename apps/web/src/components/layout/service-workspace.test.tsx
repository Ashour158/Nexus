import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {ServiceWorkspace} from './service-workspace';

const me=vi.hoisted(()=>({userId:'admin',tenantId:'tenant',roles:['SUPER_ADMIN'],accessToken:null}));
vi.mock('@/stores/auth.store',()=>({useAuthStore:(select:(value:typeof me)=>unknown)=>select(me)}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();me.roles=['SUPER_ADMIN'];});

it('shows the occupied seat, retires the exact withdrawn grant and reloads availability',async()=>{
  const next={id:'new',firstName:'New',lastName:'Staff',email:'new@example.test',status:'none'};
  const stale={id:'old',firstName:'Former',lastName:'Staff',email:'former@example.test',status:'disconnected',grantId:'original'};
  const response=(data:unknown)=>new Response(JSON.stringify({success:true,data}));
  const call=vi.fn().mockResolvedValueOnce(response({configured:true,occupied:1,seats:1,members:[stale,next]}))
    .mockResolvedValueOnce(response({action:'revoke'}))
    .mockResolvedValueOnce(response({configured:true,occupied:0,seats:1,members:[next]}));
  vi.stubGlobal('fetch',call);
  render(<ServiceWorkspace manage/>);
  expect(await screen.findByText('No longer linked')).toBeTruthy();
  expect((screen.getByText('Invite agent') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('Revoke access'));
  await waitFor(()=>expect(screen.queryByText('No longer linked')).toBeNull());
  expect(JSON.parse(call.mock.calls[1][1].body)).toEqual({action:'revoke',userId:'old',grantId:'original'});
  expect((screen.getByText('Invite agent') as HTMLButtonElement).disabled).toBe(false);
});
it('never fetches the seat list for an ordinary admin',()=>{
  me.roles=['ADMIN'];
  const call=vi.fn();
  vi.stubGlobal('fetch',call);
  render(<ServiceWorkspace manage/>);
  expect(call).not.toHaveBeenCalled();
});
