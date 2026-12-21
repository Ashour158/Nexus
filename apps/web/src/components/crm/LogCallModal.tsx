'use client';

import { CallbackFields, callbackInstant, defaultTime } from './CallbackTime';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { apiClients } from '@/lib/api-client';
import { Modal } from '@/components/ui/modal';
import { useCompleteActivity } from '@/hooks/use-activities';
import { useAuthStore } from '@/stores/auth.store';

interface LogCallModalProps {
  contactId?: string;
  leadId?: string;
  accountId?: string;
  dealId?: string;
  children?: ReactNode;
  disabled?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

const OUTCOMES = ['UNCONFIRMED', 'CONNECTED', 'NO_ANSWER', 'VOICEMAIL', 'BUSY', 'WRONG_NUMBER'];
const field = 'mt-1 block w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm';

export function LogCallModal({
  contactId, leadId, accountId, dealId, children, disabled, onClose, onSaved,
}: LogCallModalProps) {
  const [direction, setDirection] = useState('OUTBOUND');
  const [outcome, setOutcome] = useState('UNCONFIRMED');
  const [duration, setDuration] = useState('');
  const [started, setStarted] = useState<number>();
  const [notes, setNotes] = useState('');
  const [recordingUrl, setRecordingUrl] = useState('');
  const [followUp, setFollowUp] = useState(false);
  const [subject, setSubject] = useState('');
  const [callback, setCallback] = useState(defaultTime);
  const [dueDate, setDueDate] = useState('');
  const [savedCall, setSavedCall] = useState<string>();
  const [requestId] = useState(() => crypto.randomUUID());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const token = useAuthStore(s => s.accessToken);
  const tenant = useAuthStore(s => s.tenantId);
  const complete = useCompleteActivity();
  const close = useCallback(() => { if (!saving) onClose(); }, [saving, onClose]);

  useEffect(() => {
    if (started === undefined) return;
    const tick = window.setInterval(() => setDuration(String(Math.floor((Date.now() - started) / 1000))), 1000);
    return () => window.clearInterval(tick);
  }, [started]);

  function stop() {
    const seconds = started === undefined ? duration : String(Math.floor((Date.now() - started) / 1000));
    setDuration(seconds);
    setStarted(undefined);
    return seconds;
  }

  async function save() {
    if (disabled || saving) return;
    const instant = followUp && callbackInstant(dueDate, callback);
    if (followUp && (!instant || Date.parse(instant) <= Date.now())) {
      setError('Choose a valid future callback time and time zone.');
      return;
    }
    if (followUp && !subject.trim()) { setError('Enter a follow-up subject.'); return; }
    setSaving(true);
    setError('');
    let id = savedCall;
    try {
      if (!id) {
        const seconds = stop();
        const res = await fetch('/api/crm/activities/call', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(tenant ? { 'x-tenant-id': tenant } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
          body: JSON.stringify({ requestId, contactId, leadId, accountId, dealId, direction, outcome, notes,
            durationSeconds: seconds ? Number(seconds) : undefined, recordingUrl: recordingUrl || undefined }),
        });
        const result = await res.json().catch(() => null);
        if (!res.ok || result?.success === false || !result?.data?.id) {
          throw new Error(result?.error?.message || 'Call could not be confirmed. Retry with the same details to recover the saved call.');
        }
        id = String(result.data.id);
        setSavedCall(id);
      }
      // The CRM creates the linked task and completes the call atomically.
      // Preserve both identifiers after a lost response so retry is safe.
      // A plain completion has no idempotency key. Check whether a previous
      // request committed before resubmitting after an interrupted response.
      const confirmed = savedCall && !followUp &&
        (await apiClients.activities.get<{ status: string }>('/activities/' + id)).status === 'COMPLETED';
      if (!confirmed) {
        await complete.mutateAsync({ id, outcome, followUp: followUp ? {
          requestId, subject: subject.trim(), dueDate: instant as string, timeZone: callback.zone,
        } : undefined });
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(id ? (followUp ? 'Call saved. The follow-up was not confirmed. Check Tasks before changing the time or retry with the original details.'
        : 'Call saved. Completion was not confirmed. Retry to finish logging it.')
        : err instanceof Error ? err.message : 'Unable to log call.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open onClose={close} title="Log a Call">
      <form className="space-y-4 text-sm text-on-surface" onSubmit={event => { event.preventDefault(); void save(); }}>
        <fieldset disabled={saving || !!savedCall} className="space-y-3">
          {children}
          <div className="grid grid-cols-2 gap-3">
            <label>Direction
              <select className={field} value={direction} onChange={e => setDirection(e.target.value)}>
                <option value="OUTBOUND">Outbound</option><option value="INBOUND">Inbound</option>
              </select>
            </label>
            <label>Outcome
              <select className={field} value={outcome} onChange={e => setOutcome(e.target.value)}>
                {OUTCOMES.map(o => <option key={o} value={o}>{o.replaceAll('_', ' ')}</option>)}
              </select>
            </label>
          </div>
          <div className="flex items-end gap-3">
            <label className="flex-1">Duration (seconds)
              <input type="number" min="0" step="1" className={field} value={duration}
                onChange={e => { setStarted(undefined); setDuration(e.target.value); }} />
            </label>
            <button type="button" className="rounded-lg border border-outline-variant px-3 py-2"
              onClick={() => { if (started !== undefined) stop(); else { setDuration('0'); setStarted(Date.now()); } }}>
              {started === undefined ? 'Start timer' : 'Stop timer'}
            </button>
          </div>
          <label className="block">Notes
            <textarea rows={3} className={field} value={notes} onChange={e => setNotes(e.target.value)} />
          </label>
          <label className="block">Recording URL (optional)
            <input type="url" placeholder="https://…" className={field} value={recordingUrl} onChange={e => setRecordingUrl(e.target.value)} />
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={followUp} onChange={e => setFollowUp(e.target.checked)} />Create follow-up task
          </label>
        </fieldset>
        {followUp && <fieldset disabled={saving} className="space-y-2">
          <label className="block">Subject<input required maxLength={200} className={field} value={subject} onChange={e => setSubject(e.target.value)} /></label>
          <label className="block">Due date<input required type="date" className={field} value={dueDate} onChange={e => setDueDate(e.target.value)} /></label>
          <CallbackFields day={dueDate} value={callback} change={setCallback} disabled={saving} />
        </fieldset>}
        {error && <p role="alert" className="rounded-lg bg-error-container p-3 text-on-error-container">{error}</p>}
        <div className="flex gap-3">
          <button type="button" disabled={saving} onClick={close} className="flex-1 rounded-lg border border-outline-variant py-2">Cancel</button>
          <button type="submit" disabled={disabled || saving} className="flex-1 rounded-lg bg-primary py-2 text-on-primary disabled:opacity-50">
            {saving ? 'Saving…' : savedCall ? (followUp ? 'Retry follow-up' : 'Retry completion') : 'Log Call'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
