import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Activity } from '@nexus/shared-types';
import { closeLabel } from '@/components/deals/register-data';
import { salesDay, closeWarning, cairoDay, closePeriods, inPeriod, registerUrl, stageInfo, type SalesDeal } from './sales-model';
import { TeamOverview } from './team-overview';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { MyDay } from './my-day';
import { useAuthStore } from '@/stores/auth.store';

function renderDay() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>
    <MyDay userId="owner" today={today} now={new Date(today + 'T09:00:00')} currency="EGP" deals={deals} stages={stages} />
  </QueryClientProvider>);
}

const today = '2026-12-16';
const deals = [
  { id: 'd1', ownerId: 'owner', currency: 'EGP', name: 'Renewal', accountName: 'Nile Foods', status: 'OPEN',
    amount: '440000', stageId: 's1', stage: { name: 'Proposal' }, expectedCloseDate: '2026-12-18T00:00:00Z' },
  { id: 'd2', ownerId: 'other', currency: 'EGP', name: 'Site', status: 'OPEN',
    amount: '200000', stageId: 's2', stage: { name: 'Discovery' }, expectedCloseDate: null },
] as SalesDeal[];
const stages = stageInfo(deals, []);
const mock = vi.hoisted(() => ({ leads: vi.fn(), approvals: vi.fn(), reschedule: vi.fn(), complete: vi.fn(), note: vi.fn(), change: vi.fn(), tasks: [] as Activity[], calendar: vi.fn(), steps: vi.fn() }));
vi.mock('@/components/approvals/ApprovalDetailDrawer', () => ({
  ApprovalDetailDrawer: ({ requestId }: { requestId: string }) => <div role="dialog">{requestId}</div>,
}));
vi.mock('@/lib/api-client', () => ({ apiClients: {
  integration: { get: mock.calendar }, cadence: { get: mock.steps },
  leads: { get: mock.leads }, workflow: { get: mock.approvals },
  telephony: { get: async () => [] },
} }));
vi.mock('@/hooks/use-activities', () => ({
  useRescheduleActivity: () => ({ mutateAsync: mock.reschedule }),
  useActivities: () => ({ data: { data: mock.tasks } }),
  useCompleteActivity: () => ({ mutateAsync: mock.complete }),
  useUpdateActivity: () => ({ mutateAsync: mock.change }),
}));
vi.mock('@/hooks/use-deals', () => ({ useDeal: () => ({}), useUpdateDeal: () => ({ mutateAsync: vi.fn() }) }));
vi.mock('@/hooks/use-contacts', () => ({ useContact: () => ({}) }));
vi.mock('@/hooks/use-users', () => ({ useUsers: () => ({ data: { data: [
  { id: 'other', firstName: 'Amina', isActive: true },
  { id: 'inactive', firstName: 'Former', isActive: false },
] } }) }));
vi.mock('@/hooks/use-notes', () => ({ useCreateNote: () => ({ mutateAsync: mock.note }) }));

describe('sales dashboard', () => {
  beforeEach(() => {
    mock.calendar.mockResolvedValue([]);
    mock.leads.mockResolvedValue({ data: [], total: 0 });
    mock.approvals.mockResolvedValue({ data: [], total: 0 });
    mock.steps.mockResolvedValue([]);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ connected: false })));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('allows own-scope scheduling but reserves reassignment for team scope', () => {
    vi.spyOn(useAuthStore.getState(), 'hasPermission').mockImplementation(key => key === 'activities:update');
    mock.tasks = [{ id: 'a', type: 'TASK', status: 'PLANNED', subject: 'Follow up', ownerId: 'owner', updatedAt: today }] as Activity[];
    renderDay();
    expect(screen.getByRole('button', {name:'Reschedule'})).toBeInTheDocument();
    expect(screen.queryByRole('button', {name:'Reassign'})).toBeNull();
    expect(mock.leads).not.toHaveBeenCalled();
    expect(mock.approvals).not.toHaveBeenCalled();
  });

  it('hides all task writes when update access is denied', () => {
    vi.spyOn(useAuthStore.getState(), 'hasPermission').mockReturnValue(false);
    mock.tasks = [{ id: 'a', type: 'TASK', status: 'PLANNED', subject: 'Read only', ownerId: 'owner', updatedAt: today }] as Activity[];
    renderDay();
    expect(screen.queryByRole('button', {name:/Reschedule|Reassign|Mark done/})).toBeNull();
  });

  it('requires confirmation of a versioned handoff and leaves selection on a failed write', async () => {
    mock.tasks = [{ id: 'a', type: 'TASK', status: 'PLANNED', subject: 'Transfer me', ownerId: 'owner', updatedAt: today }] as Activity[];
    mock.change.mockRejectedValueOnce(new Error('Conflict')).mockResolvedValueOnce({id:'a', ownerId:'other'});
    renderDay();
    expect(screen.queryByText(/Former/)).toBeNull();
    fireEvent.change(screen.getByLabelText('New owner'), {target:{value:'other'}});
    fireEvent.click(screen.getByRole('button', {name:'Reassign'}));
    await screen.findByRole('alert');
    expect(screen.getByRole('heading',{name:'Transfer me'})).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name:'Reassign'}));
    await screen.findByText('Reassigned · Transfer me');
    expect(mock.change).toHaveBeenCalledWith({id:'a', data:{ownerId:'other'}, updatedAt:today});
    mock.change.mockClear();
  });

  it('combines local meetings, due steps and unread replies in a selectable workspace', async () => {
    mock.tasks = [];
    const at = new Date(today + 'T11:00:00').toISOString();
    mock.calendar.mockResolvedValue([
      { id: 'm', summary: 'Technical workshop', startAt: at, eventType: 'meeting' },
      { id: 't', summary: 'Tomorrow meeting', startAt: new Date('2026-12-17T00:01:00').toISOString() },
    ]);
    mock.steps.mockResolvedValue([{ id: 's', scheduledAt: at, subject: 'Try prototype', type: 'EMAIL', sequence: 'Trial' }]);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.includes('connection') ? { connected: true } : [
      { threadId: 'in', subject: 'Updated terms', isRead: false, unreadFrom: 'A <a@example.org>', sentAt: at },
      { threadId: 'out', subject: 'Already read', isRead: true, sentAt: at },
    ])));
    renderDay();
    expect(await screen.findByRole('button', { name: /Technical workshop/ })).toBeInTheDocument();
    expect(screen.queryByText('Tomorrow meeting')).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Try prototype/ })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Updated terms/ }));
    expect(screen.queryByText('Already read')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Call' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log Call' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Email' }));
    expect(screen.getByDisplayValue('a@example.org')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Re: Updated terms')).toBeInTheDocument();
  });

  it('ranks across sources, filters owners and advances after rescheduling', async () => {
    const at = today + 'T08:00:00';
    mock.tasks = [
      { id: 'call', ownerId: 'owner', type: 'CALL', status: 'PLANNED', subject: 'Call buyer', dueDate: at },
      { id: 'task', ownerId: 'owner', type: 'TASK', status: 'PLANNED', subject: 'Send offer', dueDate: at, priority: 'URGENT' },
    ] as Activity[];
    mock.leads.mockResolvedValue({ data: [
      { id: 'l', firstName: 'Nora', ownerId: 'owner', firstTouchDueAt: at },
      { id: 'x', firstName: 'Private', ownerId: 'other', firstTouchDueAt: at },
    ], total: 2 });
    mock.calendar.mockResolvedValue([{ id: 'm', summary: 'Starting soon', startAt: today + 'T09:05:00' }]);
    mock.approvals.mockResolvedValue({ data: [
      { id: 'a', module: 'Discount', createdAt: at, status: 'PENDING', tenantId: 'test-tenant',
        steps: [{ order: 1, status: 'PENDING', approverId: 'owner' }] },
      { id: 'b', module: 'Secret', createdAt: at, status: 'PENDING', tenantId: 'other' },
    ], total: 2 });
    renderDay();
    await screen.findByRole('heading', {name:'Starting soon'});
    expect(screen.queryByText(/Private|Secret/)).toBeNull();
    fireEvent.click(screen.getByRole('button', {name:'Next item'}));
    expect(screen.getByRole('heading', {name:'Send offer'})).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name:'+30 min'}));
    await screen.findByRole('heading', {name:'Starting soon'});
    fireEvent.click(screen.getByRole('button', {name:/Nora/}));
    expect(screen.getByRole('link', {name:'Open original'})).toHaveAttribute('href','/leads/l');
    fireEvent.click(screen.getByRole('button', {name:/Call buyer/}));
    expect(screen.getByRole('button', {name:'Log Call'})).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name:/Discount/}));
    expect(screen.getByRole('button', {name:'Review request'})).toBeInTheDocument();
    mock.reschedule.mockClear();
  });

  it.each([['en', 'Escalated', 'Review request'], ['ar', 'طلب مُصعّد', 'مراجعة الطلب']])(
    'shows only actionable approval steps in %s and discards a revoked review',
    async (locale, escalation, review) => {
      mock.tasks = [];
      const step = { order: 1, status: 'PENDING', approverId: 'owner' };
      const base = { status: 'PENDING', tenantId: 'test-tenant', createdAt: today + 'T08:00:00',
        requestedBy: 'rep', module: 'quote', steps: [step] };
      const expired = { ...step, delegatedUntil: new Date(today + 'T08:59:59').toISOString(), delegatedFrom: 'other' };
      const data = [
        { ...base, id: 'valid', status: 'ESCALATED', recordId: 'private-key',
          data: { customerName: 'Nile Foods', quoteNumber: 'Q-402' }, steps: [{ ...expired, delegatedFrom: 'owner', approverId: 'other' }] },
        { ...base, id: 'future', steps: [{ ...step, approverId: 'other' }, { ...step, order: 2 }] },
        { ...base, id: 'own', requestedBy: 'owner' },
        { ...base, id: 'own-quote', data: { ownerId: 'owner' } },
        { ...base, id: 'second-vote', steps: [step, { ...step, status: 'APPROVED' }] },
        { ...base, id: 'expired', steps: [expired] },
        { ...base, id: 'unknown', steps: undefined },
        { ...base, id: 'wrong-tenant', tenantId: 'other' },
      ];
      mock.approvals.mockResolvedValue({ data, total: data.length });
      const client = new QueryClient();
      const access = vi.spyOn(useAuthStore.getState(), 'hasPermission').mockReturnValue(true);
      const workspace = () => <QueryClientProvider client={client}><NavigationLocale.Provider value={locale}>
        <MyDay userId="owner" today={today} now={new Date(today + 'T09:00:00')} currency="EGP" deals={deals} stages={stages} />
      </NavigationLocale.Provider></QueryClientProvider>;
      const view = render(workspace());
      expect(await screen.findByRole('heading', { name: /Nile Foods.*Q-402/ })).toHaveTextContent(escalation);
      expect(screen.queryByText('private-key')).toBeNull();
      expect(screen.queryByRole('button', { name: /Next item|العنصر التالي/ })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: review }));
      expect(screen.getByRole('dialog')).toHaveTextContent('valid');
      access.mockImplementation(key => key !== 'approvals:decide');
      view.rerender(workspace());
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('button', { name: review })).toBeNull();
      access.mockReturnValue(true);
      view.rerender(workspace());
      await screen.findByRole('button', { name: review });
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  );

  it('does not request threads when disconnected', async () => {
    mock.tasks = [];
    renderDay();
    expect(await screen.findByText('Inbox disconnected.')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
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

  it('schedules a requested callback and keeps the outcome attached to the next action', async () => {
    mock.tasks = [{ id: 'task1', ownerId: 'owner', type: 'TASK', status: 'PLANNED', subject: 'Discuss terms', dueDate: today }] as Activity[];
    mock.complete.mockResolvedValueOnce({});
    renderDay();
    fireEvent.change(screen.getByLabelText('Task outcome'), { target: { value: 'CALLBACK_REQUESTED' } });
    expect(screen.getByLabelText('Follow-up task')).toHaveValue('Call back · Discuss terms');
    expect(screen.queryByRole('button', { name: 'Remove follow-up' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Customer time zone'), { target: { value: 'Asia/Riyadh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Complete and schedule' }));
    await screen.findByRole('button', { name: 'Undo' });
    expect(mock.complete).toHaveBeenCalledWith({
      id: 'task1', outcome: 'CALLBACK_REQUESTED',
      followUp: { requestId: expect.any(String), subject: 'Call back · Discuss terms', timeZone: 'Asia/Riyadh', dueDate: '2026-12-17T07:00:00.000Z' },
    });
    mock.complete.mockClear();
  });

  it('retains a separate follow-up on retry and leaves the original subject intact', async () => {
    mock.tasks = [{ id: 'task1', ownerId: 'owner', type: 'TASK', status: 'PLANNED', dealId: 'd1', subject: 'Send terms', dueDate: today }] as Activity[];
    mock.complete.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({});
    renderDay();
    fireEvent.change(screen.getByLabelText('Task outcome'), { target: { value: 'CONNECTED' } });
    fireEvent.click(screen.getByRole('button', { name: 'Schedule a follow-up' }));
    fireEvent.change(screen.getByLabelText('Follow-up task'), { target: { value: 'Check contract' } });
    fireEvent.change(screen.getByLabelText('Callback time'), { target: { value: '15:00' } });
    fireEvent.change(screen.getByLabelText('Customer time zone'), { target: { value: 'Asia/Riyadh' } });
    const submit = screen.getByRole('button', { name: 'Complete and schedule' });
    fireEvent.click(submit);
    await screen.findByRole('alert');
    fireEvent.click(submit);
    await screen.findByRole('button', { name: 'Undo' });
    expect(mock.complete.mock.calls[0]).toEqual(mock.complete.mock.calls[1]);
    expect(mock.complete).toHaveBeenCalledWith(expect.objectContaining({
      id: 'task1', outcome: 'CONNECTED', followUp: { requestId: expect.any(String), subject: 'Check contract', timeZone: 'Asia/Riyadh', dueDate: '2026-12-17T12:00:00.000Z' },
    }));
    expect(mock.change).not.toHaveBeenCalled();
    mock.complete.mockClear();
  });

  it('snoozes without completing and advances to an urgent open item only after success', async () => {
    const due = new Date(today + 'T08:00:00').toISOString();
    mock.tasks = [
      { id: 'a', ownerId: 'owner', type: 'TASK', status: 'PLANNED', priority: 'NORMAL', subject: 'First', dueDate: due },
      { id: 'b', ownerId: 'owner', type: 'TASK', status: 'PLANNED', priority: 'URGENT', subject: 'Second', dueDate: due },
      { id: 'c', ownerId: 'owner', type: 'TASK', status: 'COMPLETED', priority: 'URGENT', subject: 'Closed', dueDate: due },
    ] as Activity[];
    mock.reschedule.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
    renderDay();
    fireEvent.click(screen.getByRole('button', {name: /First/}));
    fireEvent.click(screen.getByRole('button', {name: '+30 min'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm');
    expect(screen.getByRole('heading', {name:'First'})).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name:'Reschedule'}));
    await screen.findByRole('heading', {name: 'Second'});
    expect(mock.reschedule.mock.calls[0]).toEqual(mock.reschedule.mock.calls[1]);
    expect(mock.reschedule).toHaveBeenCalledWith(expect.objectContaining({
      id:'a', dueDate: new Date(today + 'T09:30:00').toISOString(),
    }));
    expect(screen.queryByRole('button', {name:'Undo'})).toBeNull();
  });

  it('limits My day to my tasks and avoids posting a note twice if completion fails', async () => {
    mock.tasks = [
      { id: 'task1', ownerId: 'owner', type: 'TASK', status: 'PLANNED', dealId: 'd1', subject: 'Revise quote', dueDate: today },
      { id: 'task2', ownerId: 'other', type: 'TASK', status: 'PLANNED', dealId: 'd2', subject: 'Contact Finance', dueDate: today },
    ] as Activity[];
    mock.complete.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
    renderDay();
    expect(screen.queryByText('Contact Finance')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Shared record note'), { target: { value: 'Revised quote delivered' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a task outcome');
    expect(mock.note).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Task outcome'), { target: { value: 'FULFILLED' } });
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

it('agrees on close-day warnings across dashboard and register at a tenant midnight', () => {
  const instant = new Date('2026-12-27T21:30:00Z');
  expect(salesDay(new Date('2026-03-08T04:30Z'), 'America/New_York')).toBe('2026-03-07');
  expect(salesDay(new Date('2026-03-09T04:30Z'), 'America/New_York')).toBe('2026-03-09');
  const date = '2026-12-27';
  const dubai = salesDay(instant, 'Asia/Dubai');
  const cairo = salesDay(instant, 'Africa/Cairo');
  expect(closeWarning(date, dubai)).toBe('1 day past close');
  expect(closeLabel(date, true, dubai).late).toBe(1);
  expect(closeWarning(date, cairo)).toBe('Closes today');
  expect(closeLabel(date, true, cairo).late).toBe(0);
  expect(closeWarning('2027-01-01', cairo, [0,1,2,3,4])).toBe('Weekend close');
  expect(closeWarning('2027-01-01', cairo, [1,2,3,4,5])).toBe('');
});
