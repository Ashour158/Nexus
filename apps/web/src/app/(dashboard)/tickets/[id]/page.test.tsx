import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useAuthStore } from '@/stores/auth.store';
import TicketDetailPage from './page';

vi.unmock('@/stores/auth.store');

const fixture = vi.hoisted(() => ({
  id: 'ticket-one',
  post: vi.fn(),
  ticketQuery: vi.fn(),
}));
vi.mock('@/components/layout/record-tabs', () => ({ RecordTab: () => null }));
vi.mock('@/hooks/use-accounts', () => ({ useAccount: () => ({}) }));
vi.mock('@/hooks/use-contacts', () => ({ useContact: () => ({}) }));
vi.mock('@/hooks/use-campaigns', () => ({ useCampaign: () => ({}) }));
vi.mock('@/hooks/use-users', () => ({ useUsers: () => ({ data: { data: [] } }) }));
vi.mock('@/hooks/use-tickets', () => ({
  useUpdateTicket: () => ({mutate: vi.fn(), isPending:false}),
  useTicket: fixture.ticketQuery,
  useTicketHistory: () => ({ data: [] }),
  useTicketComments: () => ({ data: [] }),
  useTransitionTicket: () => ({}),
  useAssignTicket: () => ({}),
  useAddTicketComment: () => ({ mutate: fixture.post }),
  allowedNextStatuses: () => ['RESOLVED'],
}));

function session(...permissions: string[]) {
  useAuthStore.setState({ roles: [], permissions });
}
const reply = () => screen.getByLabelText('Public reply text');
const note = () => screen.getByLabelText('Internal note text');
const toggle = () => fireEvent.click(screen.getByLabelText('Internal note'));

describe('support agent workspace', () => {
  it('distinguishes missing SLA coverage and requires an accountable answer', () => {
    render(<Workspace />);
    expect(screen.getByText('No policy applied')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Change status'), { target: { value: 'RESOLVED' } });
    expect(screen.getByText('Assign a resolver first.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Resolve ticket' })).toBeDisabled();
  });

  beforeEach(() => {
    fixture.id = 'ticket-one';
    fixture.ticketQuery.mockReset().mockImplementation(() => ({
      data: {
        id: fixture.id, number: 'T-1', subject: 'Delivery', status: 'OPEN', priority: 'HIGH',
        channel: 'EMAIL', accountId: 'a1', tags: [], slaBreached: false, reopenCount: 0,
      },
    }));
    fixture.post.mockReset();
    session('tickets:read', 'tickets:update');
  });

  it('keeps separate reply and note drafts when checking history, but clears them on ticket change', () => {
    const { rerender } = render(<Workspace />);
    fireEvent.change(reply(), { target: { value: 'Public details' } });
    toggle();
    expect(note()).toHaveValue('');
    fireEvent.change(note(), { target: { value: 'Private details' } });
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Comments' }));
    expect(note()).toHaveValue('Private details');
    toggle();
    expect(reply()).toHaveValue('Public details');
    fixture.id = 'ticket-two';
    rerender(<Workspace />);
    expect(reply()).toHaveValue('');
    toggle();
    expect(note()).toHaveValue('');
    expect(fixture.post).not.toHaveBeenCalled();
  });

  it('waits for success before clearing a public draft and never infers delivery from storage', () => {
    render(<Workspace />);
    fireEvent.change(reply(), { target: { value: '  Confirmed  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post public reply' }));
    expect(reply()).toHaveValue('  Confirmed  ');
    expect(fixture.post.mock.calls[0][0]).toEqual({ id: 'ticket-one', body: 'Confirmed', isInternal: false });
    fixture.post.mockImplementationOnce((payload, callbacks) => callbacks.onSuccess({ ...payload, deliveryStatus: 'saved' }));
    fireEvent.click(screen.getByRole('button', { name: 'Post public reply' }));
    expect(reply()).toHaveValue('');
    expect(screen.getByText('Public reply saved · Delivery unconfirmed')).toBeVisible();
  });

  it('makes read-only access clear and gates assignment separately', () => {
    session('tickets:read');
    render(<Workspace />);
    expect(screen.getByText(/Comments are read-only/)).toBeVisible();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByText('Post public reply')).not.toBeInTheDocument();
  });

  it('allows assignment without update controls for a dispatcher', () => {
    session('tickets:read', 'tickets:assign');
    render(<Workspace />);
    expect(screen.getByRole('combobox', { name: 'Assignee' })).toBeVisible();
    expect(screen.queryByLabelText('Change status')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('does not fetch ticket details without read permission', () => {
    session('contacts:read');
    render(<Workspace />);
    expect(fixture.ticketQuery).not.toHaveBeenCalled();
  });
});

function Workspace() {
  return <QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
    <TicketDetailPage />
  </QueryClientProvider>;
}
