import {fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {CrmBuilder,ExportReport} from './crm-builder';
const grants=vi.hoisted(()=>new Set<string>());
vi.mock('@/stores/auth.store',()=>({useAuthStore:()=>({accessToken:'test',hasPermission:(key:string)=>grants.has(key)})}));
afterEach(()=>{grants.clear();vi.unstubAllGlobals();});

it('saves a private count grouped across the dataset using only permitted sources',async()=>{
  for(const key of ['settings:update','deals:read'])grants.add(key);
  const send=vi.fn().mockResolvedValue(Response.json({data:{id:'new'}}));
  vi.stubGlobal('fetch',send);
  const onSaved=vi.fn();
  render(<CrmBuilder onSaved={onSaved}/>);
  fireEvent.click(screen.getByText('New CRM report'));
  expect(screen.queryByText('Contacts')).toBeNull();
  fireEvent.change(screen.getByLabelText('Report name'),{target:{value:'Sales status'}});
  fireEvent.change(screen.getByLabelText(/Count all/),{target:{value:'status'}});
  fireEvent.change(screen.getByLabelText('Filter field'),{target:{value:'currency'}});
  fireEvent.change(screen.getByLabelText('Contains'),{target:{value:'EGP'}});
  fireEvent.click(screen.getByText('Save and run'));
  await waitFor(()=>expect(onSaved).toHaveBeenCalledWith('new'));
  expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({objectType:'deals',isShared:false,
    columns:['status','count'],groupBy:'status',filters:[{field:'currency',operator:'contains',value:'EGP'}]});
});
it('withholds authoring and exports without their grants',()=>{
  grants.add('deals:read');
  const view=render(<><CrmBuilder onSaved={vi.fn()}/><ExportReport id="abc"/></>);
  expect(view.container.childElementCount).toBe(0);
});
it('reports an oversized download instead of saving a partial workbook',async()=>{
  grants.add('analytics:export');
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(null,{status:422})));
  render(<ExportReport id="abc"/>);
  fireEvent.click(screen.getByText('XLSX'));
  expect((await screen.findByRole('alert')).textContent).toContain('2,000');
});
