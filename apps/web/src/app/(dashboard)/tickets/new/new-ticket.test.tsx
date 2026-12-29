import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import NewTicketPage from './page';

const mock = vi.hoisted(()=>({push:vi.fn(),submit:vi.fn(),permissions:new Set<string>()}));
vi.mock('next/navigation',()=>({useRouter:()=>({push:mock.push})}));
vi.mock('@/hooks/use-tickets',()=>({
  TICKET_PRIORITIES:['MEDIUM','HIGH'], TICKET_CHANNELS:['WEB','PHONE'],
  useCreateTicket:()=>({mutate:mock.submit}),
}));
vi.mock('@/hooks/use-accounts',()=>({useAccounts:()=>({data:{data:[{id:'a',name:'Acme'},{id:'b',name:'Beta'}]}})}));
vi.mock('@/hooks/use-contacts',()=>({
  useContacts:({accountId}:{accountId?:string})=>({data:{data:accountId ?
    [{id:accountId+'-person',firstName:'Buyer',lastName:accountId,email:accountId+'@example.org',isActive:true}] : []}}),
}));
vi.mock('@/stores/auth.store',()=>({
  useAuthStore:(select:(s:unknown)=>unknown)=>select({hasPermission:(key:string)=>mock.permissions.has(key)}),
}));
vi.mock('@/components/ui/permission-denied',()=>({PermissionDenied:()=> <p>Access denied</p>}));

afterEach(()=>{cleanup();mock.permissions.clear();vi.clearAllMocks()});

it('denies direct creation without tickets:create',()=>{
  render(<NewTicketPage/>);
  expect(screen.getByText('Access denied')).toBeDefined();
  expect(screen.queryByText('Create ticket')).toBeNull();
});

it('creates a CRM ticket on a full page with linked requester and queue-based assignment',()=>{
  for (const key of ['tickets:create','tickets:read','accounts:read','contacts:read']) mock.permissions.add(key);
  render(<NewTicketPage/>);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('Assignee')).toBeNull();
  const change=(label:string|RegExp,value:string)=>fireEvent.change(screen.getByLabelText(label),{target:{value}});
  change(/Subject/,'Pump unavailable');
  change(/Request type/,'Incident');
  change(/Business impact/,'Line stopped');
  change(/Tags,/,'pump, urgent, pump');
  change('Channel','PHONE');
  change('Priority','HIGH');
  change('Matching accounts','a');
  change('Matching contacts','a-person');
  expect(screen.getByLabelText('Requester email')).toHaveValue('a@example.org');
  change('Matching accounts','b');
  expect(screen.getByLabelText('Requester email')).toHaveValue('');
  change('Matching contacts','b-person');
  fireEvent.click(screen.getByText('Create ticket'));
  expect(mock.submit).toHaveBeenCalledWith(expect.objectContaining({
    subject:'Pump unavailable', description:'Business impact: Line stopped',type:'Incident',tags:['pump','urgent'],
    accountId:'b', requesterContactId:'b-person', requesterEmail:'b@example.org',
    channel:'PHONE', priority:'HIGH', assigneeId:undefined,
  }),expect.anything());
  mock.submit.mock.calls[0]![1].onSuccess({id:'new-id'});
  expect(mock.push).toHaveBeenCalledTimes(1);
  expect(mock.push).toHaveBeenCalledWith('/tickets/new-id');
});
