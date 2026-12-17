import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Activity } from '@nexus/shared-types';
import { cairoDay, closePeriods, inPeriod, registerUrl, stageInfo, type SalesDeal } from './sales-model';
import { TeamOverview } from './team-overview';
import { MyDay } from './my-day';

const today = '2026-12-16';
const deals = [
  { id: 'd1', ownerId: 'owner', currency: 'EGP', name: 'Renewal', accountName: 'Nile Foods', status: 'OPEN',
    amount: '440000', stageId: 's1', stage: { name: 'Proposal' }, expectedCloseDate: '2026-12-18T00:00:00Z' },
  { id: 'd2', ownerId: 'other', currency: 'EGP', name: 'Site', status: 'OPEN',
    amount: '200000', stageId: 's2', stage: { name: 'Discovery' }, expectedCloseDate: null },
] as SalesDeal[];
const stages = stageInfo(deals, []);
const mock = vi.hoisted(() => ({ complete: vi.fn(), note: vi.fn(), change: vi.fn(), tasks: [] as Activity[] }));
vi.mock('@/hooks/use-activities', () => ({
  useActivities: () => ({ data: { data: mock.tasks } }),
  useCompleteActivity: () => ({ mutateAsync: mock.complete }),
  useUpdateActivity: () => ({ mutateAsync: mock.change }),
}));
vi.mock('@/hooks/use-deals', () => ({ useDeal: () => ({}), useUpdateDeal: () => ({ mutateAsync: vi.fn() }) }));
vi.mock('@/hooks/use-contacts', () => ({ useContact: () => ({}) }));
vi.mock('@/hooks/use-notes', () => ({ useCreateNote: () => ({ mutateAsync: mock.note }) }));

describe('sales dashboard', () => {
  it('keeps expected closes mutually exclusive across the year boundary and separates unscheduled deals', () => {
    expect(cairoDay(new Date('2026-12-31T23:05:00Z'))).toBe('2027-01-01');
    const periods = closePeriods('2026-12-31');
    const matches = (expectedCloseDate: string | null) => periods
      .filter((p) => inPeriod({ ...deals[0]!, expectedCloseDate }, p)).map((p) => p.id);
    expect(matches('2026-12-30')).toEqual(['overdue']);
    expect(matches('2026-12-31')).toEqual(['week']);
    expect(matches('2027-01-02')).toEqual(['week']);
    expect(matches('2027-01-03')).toEqual(['next']);
    expect(matches('2027-01-10')).toEqual(['later']);
    expect(matches(null)).toEqual(['missing']);
    expect(registerUrl('EGP', '', '', periods[4])).toContain('closeMissing=1');
  });

  it('preserves stage, date, owner and currency in the register link', () => {
    render(<TeamOverview today={today} stages={stages} owners={new Map([['owner', 'Salma'], ['other', 'Omar']])}
      currency="EGP" activities={[]} records={deals} />);
    fireEvent.change(screen.getByLabelText('Dashboard owner'), { target: { value: 'owner' } });
    fireEvent.click(screen.getByRole('group', { name: 'Value by stage' }).querySelector('button')!);
    fireEvent.click(screen.getByRole('button', { name: 'Count' }));
    fireEvent.click(screen.getByRole('button', { name: /This week/ }));
    const link = screen.getByRole('link', { name: 'Open in Deals' });
    expect(link).toHaveAttribute('href', '/deals?status=OPEN&currency=EGP&ownerId=owner&stageId=s1&closeFrom=2026-12-16&closeTo=2026-12-19');
  });

  it('retains a separate follow-up on retry and leaves the original subject intact', async () => {
    mock.tasks = [{ id: 'task1', ownerId: 'owner', type: 'TASK', status: 'PLANNED', dealId: 'd1', subject: 'Send terms', dueDate: today }] as Activity[];
    mock.complete.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({});
    render(<MyDay userId="owner" today={today} now={new Date(today)} currency="EGP" deals={deals} stages={stages} />);
    fireEvent.click(screen.getByRole('button', { name: 'Schedule a follow-up' }));
    fireEvent.change(screen.getByLabelText('Follow-up task'), { target: { value: 'Check contract' } });
    const submit = screen.getByRole('button', { name: 'Complete and schedule' });
    fireEvent.click(submit);
    await screen.findByRole('alert');
    fireEvent.click(submit);
    await screen.findByRole('button', { name: 'Undo' });
    expect(mock.complete.mock.calls[0]).toEqual(mock.complete.mock.calls[1]);
    expect(mock.complete).toHaveBeenCalledWith(expect.objectContaining({
      id: 'task1', followUp: { requestId: expect.any(String), subject: 'Check contract', dueDate: '2026-12-17T08:00:00.000Z' },
    }));
    expect(mock.change).not.toHaveBeenCalled();
    mock.complete.mockClear();
  });

  it('limits My day to my tasks and avoids posting a note twice if completion fails', async () => {
    mock.tasks = [
      { id: 'task1', ownerId: 'owner', type: 'TASK', status: 'PLANNED', dealId: 'd1', subject: 'Revise quote', dueDate: today },
      { id: 'task2', ownerId: 'other', type: 'TASK', status: 'PLANNED', dealId: 'd2', subject: 'Contact Finance', dueDate: today },
    ] as Activity[];
    mock.complete.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
    render(<MyDay userId="owner" today={today} now={new Date(today)} currency="EGP" deals={deals} stages={stages} />);
    expect(screen.queryByText('Contact Finance')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Shared record note'), { target: { value: 'Revised quote delivered' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not complete the task');
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(mock.change).toHaveBeenCalledWith({ id: 'task1', data: { status: 'PLANNED', outcome: '', endDate: null } }));
    expect(mock.note).toHaveBeenCalledTimes(1);
    expect(mock.note).toHaveBeenCalledWith(expect.objectContaining({ dealId: 'd1', content: 'Revised quote delivered' }));
    expect(mock.complete).toHaveBeenCalledTimes(2);
  });
});
