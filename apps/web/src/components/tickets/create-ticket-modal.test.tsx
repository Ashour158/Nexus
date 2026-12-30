import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CreateTicketModal } from './create-ticket-modal';

const submit = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/modal', () => ({ Modal: ({children}: {children: React.ReactNode}) => children }));
vi.mock('@/hooks/use-tickets', () => ({
  TICKET_PRIORITIES: ['MEDIUM'], TICKET_CHANNELS: ['WEB'],
  useCreateTicket: () => ({mutate: submit, isPending: false}),
}));
vi.mock('@/hooks/use-accounts', () => ({useAccounts: () => ({data:{data:[{id:'a',name:'Acme'},{id:'b',name:'Beta'}]}})}));
vi.mock('@/hooks/use-contacts', () => ({
  useContacts: ({accountId}: {accountId?: string}) => ({
    data: { data: accountId ? [{id:accountId+'-person', firstName:accountId, lastName:'Buyer'}] : [] },
  }),
}));
vi.mock('@/stores/auth.store', () => ({useAuthStore: () => false}));

it('submits a campaign handoff once before pending state renders and allows a retry on error', () => {
  render(<CreateTicketModal open onClose={() => {}} handoff={{memberId:'m',campaignId:'camp',contactId:'c',email:'c@example.test'}} />);
  expect(screen.getByDisplayValue('c@example.test')).toHaveAttribute('readonly');
  fireEvent.change(screen.getByLabelText(/Subject/), {target:{value:'Follow up'}});
  const button = screen.getByRole('button',{name:'Create ticket'});
  fireEvent.click(button);
  fireEvent.click(button);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][0].campaignHandoff).toEqual({campaignId:'camp',memberId:'m'});
  submit.mock.calls[0][1].onError();
  fireEvent.click(button);
  expect(submit).toHaveBeenCalledTimes(2);
});

it('keeps the offline draft, never sends on reconnect, and admits a single manual submission', () => {
  submit.mockClear();
  const network = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  render(<CreateTicketModal open onClose={vi.fn()} handoff={{memberId:'m',campaignId:'camp',contactId:'c',email:'c@example.test'}} />);
  const subject = screen.getByLabelText(/Subject/);
  fireEvent.change(subject, { target: { value: 'Broken pump' } });
  network.mockReturnValue(false);
  fireEvent(window, new Event('offline'));
  expect(screen.getByRole('alert')).toHaveTextContent('offline');
  const button = screen.getByRole('button', { name: 'Create ticket' });
  expect(button).toBeDisabled();
  fireEvent.submit(subject.closest('form')!);
  network.mockReturnValue(true);
  fireEvent(window, new Event('online'));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(subject).toHaveValue('Broken pump');
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(submit).toHaveBeenCalledTimes(1);
  network.mockRestore();
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Broken pump' }), expect.anything());
});

it('clears the previous buyer and scopes the contact picker when the account changes', () => {
  render(<CreateTicketModal open onClose={vi.fn()} />);
  const choose = (value: string) => fireEvent.change(screen.getByLabelText('Matching accounts'), {target:{value}});
  choose('a');
  fireEvent.change(screen.getByLabelText('Matching contacts'), {target:{value:'a-person'}});
  expect(screen.getByLabelText('Matching contacts')).toHaveValue('a-person');
  choose('b');
  expect(screen.getByLabelText('Matching contacts')).toHaveValue('');
  expect(screen.queryByRole('option', { name: /a Buyer/ })).toBeNull();
  expect(screen.getByRole('option', { name: /b Buyer/ })).toBeTruthy();
});
