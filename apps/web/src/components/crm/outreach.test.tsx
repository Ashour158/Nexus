import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { DealMeddicicForm } from '@/components/deals/deal-meddic-form';
import { LogCallModal } from './LogCallModal';
import { EnrollmentForm } from '@/components/cadences/EnrollInCadence';
import { DueStepsQueue } from '@/components/cadences/DueStepsQueue';

const api = vi.hoisted(() => ({ meddic: vi.fn(), get: vi.fn(), post: vi.fn(), search: vi.fn(), activity: vi.fn(), complete: vi.fn() }));
vi.mock('@/hooks/use-meddic', () => ({ useUpdateMeddic: () => ({ mutateAsync: api.meddic }) }));
vi.mock('@/lib/api-client', () => ({
  apiClients: {
    cadence: { get: api.get, post: api.post }, crm: { get: api.search },
    activities: { get: api.activity, post: api.complete },
    telephony: { get: async () => [] },
    leads: { get: async () => ({ firstName: 'Sue', lastName: 'Miles', id: 'lead', doNotContact: true }) },
  },
}));

function show(component: ReactNode) {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {component}
  </QueryClientProvider>);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('outreach', () => {
  it('restores MEDDPICC champion and procurement fields without duplicating them on save', async () => {
    const champion = { identified: true, name: 'sue', notes: 'Sponsor\nContact: sue\nStrength: 4/5' };
    const paperProcess = { score: 80, notes: 'Procurement: STANDARD\nLegal review required' };
    show(<DealMeddicicForm dealId="deal" initialData={{ champion, paperProcess }}
      contacts={[{ firstName: 'Sue', lastName: 'Miles', id: 'sue' }]} />);
    fireEvent.click(screen.getByText('Champion'));
    expect(screen.getByDisplayValue('Sue Miles')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save MEDDIC' }));
    await waitFor(() => expect(api.meddic).toHaveBeenCalledWith({ id: 'deal', data: expect.objectContaining({ champion, paperProcess }) }));
  });
  it('measures elapsed seconds, permits an override and preserves failed call drafts', async () => {
    const close = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { message: 'Save refused' } }, { status: 403 })));
    vi.useFakeTimers();
    show(<LogCallModal leadId="lead" onClose={close} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByText('Start timer'));
    act(() => vi.advanceTimersByTime(4200));
    fireEvent.click(screen.getByText('Stop timer'));
    expect(screen.getByLabelText('Duration (seconds)')).toHaveValue(4);
    vi.useRealTimers();
    fireEvent.change(screen.getByLabelText('Duration (seconds)'), { target: { value: '42' } });
    fireEvent.click(screen.getByText('Log Call'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Save refused');
    expect(close).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith('/api/crm/activities/call', expect.objectContaining({ body: expect.stringContaining('"durationSeconds":42') }));
  });

  it('completes calls without follow-ups and confirms a lost response before retrying', async () => {
    const saved = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: { id: 'call' } })));
    api.complete.mockRejectedValueOnce(new Error('lost response'));
    api.activity.mockResolvedValueOnce({ status: 'COMPLETED' });
    show(<LogCallModal leadId="lead" onClose={vi.fn()} onSaved={saved} />);
    expect(screen.getByLabelText('Outcome')).toHaveValue('UNCONFIRMED');
    fireEvent.change(screen.getByLabelText('Outcome'), { target: { value: 'CONNECTED' } });
    fireEvent.click(screen.getByText('Log Call'));
    fireEvent.click(await screen.findByText('Retry completion'));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(api.complete).toHaveBeenCalledExactlyOnceWith('/activities/call/complete', { outcome: 'CONNECTED', followUp: undefined });
    expect(api.activity).toHaveBeenCalledWith('/activities/call');
  });

  it('retries an interrupted follow-up with the original request id and never posts the call twice', async () => {
    const saved = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: { id: 'call' } })));
    const day = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    api.complete.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({});
    show(<LogCallModal dealId="deal" onClose={vi.fn()} onSaved={saved} />);
    fireEvent.click(screen.getByLabelText('Create follow-up task'));
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Send terms' } });
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: day } });
    fireEvent.click(screen.getByText('Log Call'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Call saved');
    fireEvent.click(screen.getByText('Retry follow-up'));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(api.complete.mock.calls[0]).toEqual(api.complete.mock.calls[1]);
    expect(api.complete).toHaveBeenCalledWith('/activities/call/complete', expect.objectContaining({
      followUp: { requestId: expect.any(String), subject: 'Send terms', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, dueDate: new Date(day + 'T10:00:00').toISOString() },
    }));
  });

  it('uses real template length, matches only exact email recipients and reports partial enrollment', async () => {
    api.get.mockResolvedValue([{ id: 'cad', objectType: 'LEAD', name: 'Trial', steps: Array(8).fill({ type: 'EMAIL' }) }]);
    api.search.mockResolvedValue({ data: [{ id: 'lead', email: 'sue@example.org' }] });
    api.post.mockResolvedValueOnce({ outcome: 'enrolled' });
    show(<EnrollmentForm />);
    fireEvent.change(await screen.findByLabelText(/Start at step/), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText('Email addresses'), { target: { value: 'sue@example.org,u@example.org' } });
    fireEvent.click(screen.getByText('Confirm enrollment'));
    expect(await screen.findByRole('alert')).toHaveTextContent('1 of 2');
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/rep-steps/enroll', {
      cadenceId: 'cad', objectType: 'LEAD', objectId: 'lead', startStep: 8,
    });
    expect(screen.getByLabelText('Email addresses')).toHaveValue('u@example.org');
  });

  it('keeps unknown results for retry and sends the prior enrollment version only after confirmation', async () => {
    const done = vi.fn();
    const restartFrom = '2026-12-01T10:00:00.000Z';
    api.get.mockResolvedValue([{ id: 'cad', objectType: 'LEAD', name: 'Trial', steps: [{ type: 'EMAIL' }] }]);
    api.post.mockResolvedValueOnce({ outcome: 'already' }).mockResolvedValueOnce({ outcome: 'blocked' })
      .mockResolvedValueOnce({ outcome: 'restart', restartFrom }).mockResolvedValueOnce({})
      .mockResolvedValueOnce({ outcome: 'restarted' }).mockResolvedValueOnce({ outcome: 'enrolled' });
    show(<EnrollmentForm selection={{ objectType: 'LEAD', ids: ['live','blocked','old','unknown'], onDone: done }} />);
    await screen.findByLabelText(/Start at step/);
    fireEvent.click(screen.getByText('Enroll 4 selected'));
    expect(await screen.findByRole('alert')).toHaveTextContent('0 of 4 enrolled. 1 already enrolled, 1 blocked, 1 awaiting restart, 1 failed.');
    expect(done).not.toHaveBeenCalled();
    expect(api.post.mock.calls[2]![1]).not.toHaveProperty('restartFrom');
    fireEvent.click(screen.getByText('Confirm restart and retry'));
    await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(api.post.mock.calls.map(call => call[1].objectId)).toEqual(['live','blocked','old','unknown','old','unknown']);
    expect(api.post.mock.calls[4]![1]).toMatchObject({ objectId: 'old', restartFrom });
    expect(api.post.mock.calls[5]![1]).not.toHaveProperty('restartFrom');
  });

  it('reconciles an invalid disposition receipt and a subsequent conflict with another device', async () => {
    api.activity.mockResolvedValue({ data: [] });
    const first = { id: 'old', scheduledAt: '2026-12-15', subject: 'Trial', type: 'CALL_TASK', objectType: 'LEAD', objectId: 'lead' };
    const replacement = { ...first, id: 'new', subject: 'Restarted' };
    api.get.mockResolvedValueOnce([first]).mockResolvedValueOnce([first]).mockResolvedValue([replacement]);
    api.post.mockResolvedValueOnce({ id: 'different' }).mockRejectedValueOnce(Object.assign(new Error('No longer due'), { status: 409 }));
    show(<DueStepsQueue />);
    await screen.findByRole('heading', { name: /Call · Trial/ });
    fireEvent.change(screen.getByLabelText(/Disposition/), { target: { value: 'Skipped' } });
    fireEvent.click(screen.getByText('Save and next'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to confirm');
    expect(screen.getByLabelText(/Disposition/)).toHaveValue('Skipped');
    fireEvent.click(screen.getByText('Save and next'));
    expect(await screen.findByRole('heading', { name: /Call · Restarted/ })).toBeInTheDocument();
    expect(screen.getByLabelText(/Disposition/)).toHaveValue('');
    expect(api.post.mock.calls.map(call => call[0])).toEqual(['/rep-steps/old/disposition','/rep-steps/old/disposition']);
  });

  it('advances the due queue only after recording the disposition and respects opt-outs', async () => {
    api.activity.mockResolvedValue({ data: [] });
    const first = { id: 'first', scheduledAt: '2026-12-15', subject: 'Trial', type: 'CALL_TASK', objectType: 'LEAD', objectId: 'lead' };
    const second = { ...first, id: 'second', scheduledAt: '2026-12-16', subject: 'Renewal', type: 'EMAIL' };
    // A failed write triggers reconciliation. The server still lists both
    // steps until the successful retry records the call.
    api.get.mockResolvedValueOnce([second, first]).mockResolvedValueOnce([first, second]).mockResolvedValue([second]);
    api.post.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ id: first.id });
    show(<DueStepsQueue />);
    expect(await screen.findByRole('heading', { name: /Call · Trial/ })).toBeInTheDocument();
    await screen.findByText('Sue Miles');
    expect(screen.getByRole('button', { name: 'Call' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Disposition/), { target: { value: 'No answer' } });
    fireEvent.click(screen.getByText('Save and next'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to confirm');
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText(/Disposition/)).toHaveValue('No answer');
    expect(screen.getByRole('heading', { name: /Call · Trial/ })).toBeInTheDocument();
    fireEvent.click(screen.getByText('Save and next'));
    expect(await screen.findByRole('heading', { name: /Email · Renewal/ })).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post).toHaveBeenCalledWith('/rep-steps/first/disposition', { disposition: 'No answer' });
    expect(screen.getByLabelText(/Disposition/)).toHaveValue('');
  });
});
