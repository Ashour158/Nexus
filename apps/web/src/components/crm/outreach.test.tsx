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
    api.complete.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({});
    show(<LogCallModal dealId="deal" onClose={vi.fn()} onSaved={saved} />);
    fireEvent.click(screen.getByLabelText('Create follow-up task'));
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Send terms' } });
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2027-02-23' } });
    fireEvent.click(screen.getByText('Log Call'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Call saved');
    fireEvent.click(screen.getByText('Retry follow-up'));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(api.complete.mock.calls[0]).toEqual(api.complete.mock.calls[1]);
    expect(api.complete).toHaveBeenCalledWith('/activities/call/complete', expect.objectContaining({
      followUp: { requestId: expect.any(String), subject: 'Send terms', dueDate: new Date('2027-02-23T10:00:00').toISOString() },
    }));
  });

  it('uses real template length, matches only exact email recipients and reports partial enrollment', async () => {
    api.get.mockResolvedValue([{ id: 'cad', objectType: 'LEAD', name: 'Trial', steps: Array(8).fill({ type: 'EMAIL' }) }]);
    api.search.mockResolvedValue({ data: [{ id: 'lead', email: 'sue@example.org' }] });
    api.post.mockResolvedValue({});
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

  it('advances the due queue only after recording the disposition and respects opt-outs', async () => {
    api.activity.mockResolvedValue({ data: [] });
    const first = { id: 'first', scheduledAt: '2026-12-15', subject: 'Trial', type: 'CALL_TASK', objectType: 'LEAD', objectId: 'lead' };
    const second = { ...first, id: 'second', scheduledAt: '2026-12-16', subject: 'Renewal', type: 'EMAIL' };
    api.get.mockResolvedValueOnce([second, first]).mockResolvedValue([second]);
    api.post.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
    show(<DueStepsQueue />);
    expect(await screen.findByRole('heading', { name: /Call · Trial/ })).toBeInTheDocument();
    await screen.findByText('Sue Miles');
    expect(screen.getByRole('button', { name: 'Call' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Disposition/), { target: { value: 'No answer' } });
    fireEvent.click(screen.getByText('Save and next'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to confirm');
    expect(screen.getByRole('heading', { name: /Call · Trial/ })).toBeInTheDocument();
    fireEvent.click(screen.getByText('Save and next'));
    expect(await screen.findByRole('heading', { name: /Email · Renewal/ })).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith('/rep-steps/first/disposition', { disposition: 'No answer' });
  });
});
