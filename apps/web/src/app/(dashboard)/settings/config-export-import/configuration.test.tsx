import {fireEvent,render,screen,waitFor} from '@testing-library/react';
import {beforeEach,expect,it,vi} from 'vitest';
import ConfigExportImportPage from './page';

const fixture=vi.hoisted(()=>({writable:true,post:vi.fn(),error:vi.fn()}));
vi.mock('@/stores/auth.store',()=>({useAuthStore:(select:(store:unknown)=>unknown)=>select({
  tenantId:'alpha',userId:'staff',hasPermission:()=>fixture.writable,
})}));
vi.mock('@/lib/use-bff',()=>({useBff:()=>({post:fixture.post})}));
vi.mock('@/lib/toast',()=>({notify:{success:vi.fn(),error:fixture.error}}));
beforeEach(()=>{vi.clearAllMocks();fixture.writable=true;});

it('does not show import controls to a viewer',()=>{
  fixture.writable=false;
  render(<ConfigExportImportPage/>);
  expect(screen.queryByLabelText('Configuration file')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('requires review of the current file and shows human-readable results',async()=>{
  fixture.post.mockImplementation(async (_path,{mode})=>({ok:true,data:{
    mode,totals:{created:1,updated:0,skipped:1},
    diff:{customFields:{create:['Zone'],update:[],skip:['Owner']}},
  }}));
  render(<ConfigExportImportPage/>);
  const file=screen.getByLabelText('Configuration file');
  const load=(text:string)=>fireEvent.change(file,{target:{files:[{text:async()=>text}]}});
  const valid=JSON.stringify({version:'1.0',entities:{customFields:[{name:'Zone'}]}});
  const preview=screen.getByRole('button',{name:'Preview changes'});
  load(valid);
  await waitFor(()=>expect(preview.hasAttribute('disabled')).toBe(false));
  expect(screen.queryByText('Apply import')).toBeNull();
  fireEvent.click(preview);
  await screen.findByText('1 new · 0 updated · 1 kept');
  expect(screen.getByText('Add · Zone')).toBeTruthy();
  load('invalid');
  await waitFor(()=>expect(fixture.error).toHaveBeenCalled());
  expect(screen.queryByText('Apply import')).toBeNull();
  expect(fixture.post).toHaveBeenCalledTimes(1);
  load(valid);
  await waitFor(()=>expect(preview.hasAttribute('disabled')).toBe(false));
  fireEvent.click(preview);
  fireEvent.click(await screen.findByText('Apply import'));
  await screen.findByText('Import result');
  expect(fixture.post.mock.calls.map(x=>x[1].mode)).toEqual(['DRY_RUN','DRY_RUN','APPLY']);
  expect(screen.queryByText('Apply import')).toBeNull();
});
