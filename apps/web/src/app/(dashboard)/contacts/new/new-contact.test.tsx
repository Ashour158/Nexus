import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import NewContactPage from './page';

const mocks = vi.hoisted(() => ({
  owner:'c000000000000000000000001',
  business:'c000000000000000000000002',
  person:'c000000000000000000000003',
  people:vi.fn().mockResolvedValue({duplicates:[]}),push:vi.fn(), create:vi.fn().mockResolvedValue({id:'saved'}),
  createAccount:vi.fn(), matches:vi.fn().mockResolvedValue([]),
}));
vi.mock('next/navigation',()=>({useRouter:()=>({push:mocks.push})}));
vi.mock('@/hooks/use-users',()=>({useUsers:()=>({})}));
vi.mock('@/hooks/use-accounts',()=>({
  useAccounts:()=>({data:{data:[{id:mocks.business,name:'Oasis',city:'Cairo',accountKind:'ORGANIZATION'}]}}),
  useCreateAccount:()=>({mutateAsync:mocks.createAccount}),
}));
vi.mock('@/lib/api-client',()=>({apiClients:{crm:{post:mocks.people},accounts:{post:mocks.matches}}}));
vi.mock('@/hooks/use-contacts',()=>({useCreateContact:()=>({mutateAsync:mocks.create})}));
vi.mock('@/components/crm/record-fields',()=>({RecordFields:({onChange}:{onChange:(value:object)=>void})=>
  <button type="button" onClick={()=>onChange({segment:'Retail'})}>Choose retail</button>}));
vi.mock('@/stores/auth.store',()=>({
  useAuthStore:(select:(user:unknown)=>unknown)=>select({userId:mocks.owner,tenantId:'tenant',hasPermission:()=>true}),
}));

afterEach(()=>{cleanup();vi.clearAllMocks()});
function start(){
  render(<NewContactPage/>);
  fireEvent.change(screen.getByLabelText(/First name/),{target:{value:'Maya'}});
  fireEvent.change(screen.getByLabelText(/Last name/),{target:{value:'Lee'}});
}

it('loads company details and saves the selected account using the real contact validator', async()=>{
  start();
  fireEvent.change(screen.getByLabelText('Matching customer accounts'),{target:{value:mocks.business}});
  expect((screen.getByLabelText('City') as HTMLInputElement).value).toBe('Cairo');
  fireEvent.click(screen.getByText('Save contact'));
  await waitFor(()=>expect(mocks.push).toHaveBeenCalledWith('/contacts/saved'));
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({accountId:mocks.business,ownerId:mocks.owner,city:'Cairo'}));
});

it('opens individual setup without reusing the business account',async()=>{
  start();
  fireEvent.change(screen.getByLabelText('Matching customer accounts'),{target:{value:mocks.business}});
  fireEvent.change(screen.getByLabelText(/Customer type/),{target:{value:'INDIVIDUAL'}});
  expect(screen.queryByText('Oasis')).toBeNull();
  mocks.createAccount.mockResolvedValue({id:mocks.person,name:'Maya Lee'});
  fireEvent.click(screen.getByText('Create individual account'));
  fireEvent.click(screen.getByText('Save and select'));
  await screen.findByText('Maya Lee');
  expect(mocks.createAccount).toHaveBeenCalledWith(expect.objectContaining({name:'Maya Lee',accountKind:'INDIVIDUAL'}));
  fireEvent.click(screen.getByText('Save contact'));
  await waitFor(()=>expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({accountId:mocks.person})));
});

it('accepts a signed-in staff identifier from an imported directory', async () => {
  const previous = mocks.owner;
  try {
    mocks.owner = 'legacy_rep-1';
    start();
    fireEvent.change(screen.getByLabelText('Matching customer accounts'), { target: { value: mocks.business } });
    fireEvent.click(screen.getByText('Save contact'));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ ownerId: mocks.owner, accountId: mocks.business })));
  } finally {
    mocks.owner = previous;
  }
});

it('keeps Desk-only renewal keys out of ordinary contact creation', async () => {
  const { ContactFormSchema } = await import('@/lib/customer-input');
  expect(ContactFormSchema.shape.accountId.safeParse('acme26').success).toBe(false);
});

it('checks the selected contact details and keeps custom fields when saving',async()=>{
  mocks.people.mockResolvedValueOnce({duplicates:[{id:'existing',name:'Maya Lee',score:95}]});
  start();
  fireEvent.change(screen.getByLabelText('Matching customer accounts'),{target:{value:mocks.business}});
  fireEvent.change(screen.getByLabelText('Email'),{target:{value:'maya@example.test'}});
  fireEvent.click(screen.getByText('Choose retail'));
  expect(await screen.findByRole('link',{name:/Maya Lee/},{timeout:4000})).toHaveAttribute('href','/contacts/existing');
  expect(mocks.people).toHaveBeenCalledWith('/duplicates/people',expect.objectContaining({
    type:'contact',email:'maya@example.test',firstName:'Maya',lastName:'Lee',
  }),expect.anything());
  fireEvent.click(screen.getByText('Save contact'));
  await waitFor(()=>expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
    customFields:{segment:'Retail'},accountId:mocks.business,
  })));
});
