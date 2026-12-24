import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CreateTicketModal } from './create-ticket-modal';

const submit = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/modal', () => ({ Modal: ({children}: {children: React.ReactNode}) => children }));
vi.mock('@/hooks/use-tickets', () => ({
  TICKET_PRIORITIES: ['MEDIUM'], TICKET_CHANNELS: ['WEB'],
  useCreateTicket: () => ({mutate: submit, isPending: false}),
}));
vi.mock('@/hooks/use-accounts', () => ({useAccounts: () => ({data:{data:[]}})}));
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
