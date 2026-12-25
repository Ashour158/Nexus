import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CreateTicketModal } from './create-ticket-modal';

const mutate = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-tickets', () => ({
  useCreateTicket: () => ({ mutate, isPending: false }),
  TICKET_PRIORITIES: ['MEDIUM'], TICKET_CHANNELS: ['WEB'],
}));
vi.mock('./assignee-picker', () => ({ AssigneePicker: () => null }));
vi.mock('@/hooks/use-accounts', () => ({ useAccounts: () => ({}) }));
vi.mock('@/hooks/use-contacts', () => ({ useContacts: () => ({}) }));

afterEach(() => { vi.restoreAllMocks(); });

it('keeps the offline draft, never sends on reconnect, and admits a single manual submission', () => {
  const network = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  render(<CreateTicketModal open onClose={vi.fn()} />);
  const subject = screen.getByLabelText(/Subject/);
  fireEvent.change(subject, { target: { value: 'Broken pump' } });
  network.mockReturnValue(false);
  fireEvent(window, new Event('offline'));
  expect(screen.getByRole('alert')).toHaveTextContent('offline');
  const submit = screen.getByRole('button', { name: 'Create ticket' });
  expect(submit).toBeDisabled();
  fireEvent.submit(subject.closest('form')!);
  network.mockReturnValue(true);
  fireEvent(window, new Event('online'));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(subject).toHaveValue('Broken pump');
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Broken pump' }), expect.anything());
});
