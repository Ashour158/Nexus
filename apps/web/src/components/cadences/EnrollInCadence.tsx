'use client';

import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { apiClients } from '@/lib/api-client';
import { notify } from '@/lib/toast';
import { PermissionDenied } from '@/components/ui/permission-denied';
import { canEnroll } from '@/config/outreach-access';
import { useAuthStore } from '@/stores/auth.store';

type ObjectType = 'LEAD' | 'CONTACT';
type Template = { id: string; name: string; objectType: ObjectType; steps: { type: string }[] };

type Selection = { objectType: ObjectType; ids: string[]; onDone?: () => void };

export function EnrollInCadence(props: Selection) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const allowed = useAuthStore(s => canEnroll(s.hasPermission, props.objectType));
  if (!allowed) return null;
  return <>
    <Button type="button" variant="secondary" onClick={() => setOpen(true)}>Enroll in Cadence</Button>
    {open && createPortal(<EnrollmentForm selection={props} onClose={close} />, document.body)}
  </>;
}

export function EnrollmentForm({ selection, onClose }: { selection?: Selection; onClose?: () => void }) {
  const allowed = useAuthStore(s => canEnroll(s.hasPermission, selection?.objectType));
  if (!allowed) return <PermissionDenied />;
  return <AuthorizedEnrollment selection={selection} onClose={onClose} />;
}

function AuthorizedEnrollment({ selection, onClose }: { selection?: Selection; onClose?: () => void }) {
  const qc = useQueryClient();
  const canReadLead = useAuthStore(s => s.hasPermission('leads:read'));
  const canReadContact = useAuthStore(s => s.hasPermission('contacts:read'));
  const tenant = useAuthStore(s => s.tenantId);
  const templates = useQuery({
    queryKey: ['cadences', 'rep-templates', tenant],
    queryFn: () => apiClients.cadence.get<Template[]>('/rep-steps/templates'),
  });
  const options = (templates.data ?? []).filter(t => (!selection || t.objectType === selection.objectType)
    && (t.objectType === 'CONTACT' ? canReadContact : canReadLead)
    && t.steps.some(step => step.type !== 'WAIT'));
  const [cadenceId, setCadenceId] = useState('');
  const [emails, setEmails] = useState('');
  const [startStep, setStartStep] = useState(1);
  const [restarts, setRestarts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [remaining, setRemaining] = useState<string[]>();
  const chosen = options.find(t => t.id === cadenceId) ?? (options.length === 1 ? options[0] : undefined);
  const close = useCallback(() => { if (!saving) onClose?.(); }, [onClose, saving]);

  async function submit() {
    if (!chosen || saving) return;
    const { id, objectType } = chosen;
    const items = [...new Set(remaining ?? selection?.ids ?? emails.toLowerCase().split(/[,\n]+/).map(e => e.trim()).filter(Boolean))];
    if (!items.length) { setMessage('Enter at least one email address.'); return; }
    setSaving(true);
    setMessage('');
    const failed = [];
    const restart: Record<string, string> = {};
    let already = 0, blocked = 0, enrolled = 0;
    for (const item of items) {
      try {
        let objectId = item;
        if (!selection) {
          const path = objectType === 'CONTACT' ? '/contacts' : '/leads';
          const page = await apiClients.crm.get<{ data: Array<{ id: string; email: string | null }> }>(path, {
            params: { search: item, limit: 100 },
          });
          const matches = page.data.filter(row => row.email?.toLowerCase() === item);
          if (matches.length !== 1) { failed.push(item); continue; }
          objectId = matches[0]!.id;
        }
        const result = await apiClients.cadence.post<{ outcome: string; restartFrom?: string }>('/rep-steps/enroll',
          { cadenceId: id, objectType, objectId, startStep, ...(restarts[objectId] && { restartFrom: restarts[objectId] }) });
        if (result.outcome === 'already') already++;
        else if (result.outcome === 'blocked') blocked++;
        else if (result.outcome === 'restart' && result.restartFrom) { restart[objectId] = result.restartFrom; failed.push(item); }
        else if (result.outcome === 'enrolled' || result.outcome === 'restarted') enrolled++;
        else failed.push(item);
      } catch { failed.push(item); }
    }
    setSaving(false);
    void qc.invalidateQueries({ queryKey: ['cadences'] });
    setRestarts(restart);
    const restartCount = Object.keys(restart).length;
    const summary = enrolled + ' of ' + items.length + ' enrolled. ' + already + ' already enrolled, ' + blocked + ' blocked, '
      + restartCount + ' awaiting restart, ' + (failed.length - restartCount) + ' failed.';
    if (failed.length || blocked) {
      setMessage(summary + (restartCount ? ' Confirm to restart ended enrollments.' : ' Check the selection before retrying.'));
      if (selection) setRemaining(failed.length ? failed : undefined);
      else setEmails(failed.join('\n'));
      return;
    }
    notify.success(summary);
    setEmails('');
    onClose?.();
    selection?.onDone?.();
  }

  const form = <form className="space-y-4 text-sm text-on-surface" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <fieldset disabled={saving} className="space-y-3">
      {templates.isLoading ? <p>Loading cadences…</p> : templates.isError ?
        <button type="button" onClick={() => void templates.refetch()}>Retry loading cadences</button> :
        !options.length ? <p>No active cadences with outreach steps available.</p> :
        <label className="block">Select cadence
          <select required className="mt-1 w-full rounded-lg border bg-surface p-2" value={chosen?.id ?? ''}
            onChange={e => { setCadenceId(e.target.value); setStartStep(1); setRestarts({}); setRemaining(undefined); setMessage(''); }}>
            <option value="">Choose a cadence</option>
            {options.map(t => <option key={t.id} value={t.id}>{t.name} · {t.objectType.toLowerCase()}s</option>)}
          </select>
        </label>}
      {!selection && <label className="block">Email addresses
        <textarea required rows={4} value={emails} onChange={e => { setEmails(e.target.value); setRestarts({}); }}
          placeholder="Separate addresses with commas or new lines" className="mt-1 w-full rounded-lg border bg-surface p-2" />
      </label>}
      {chosen && <label className="block">Start at step
        <select className="mt-1 w-full rounded-lg border bg-surface p-2" value={startStep} onChange={e => { setStartStep(Number(e.target.value)); setRestarts({}); }}>
          {chosen.steps.map((step, i) => <option key={i} value={i + 1}
            disabled={!chosen.steps.slice(i).some(s => s.type !== 'WAIT')}>Step {i + 1} · {step.type.replaceAll('_', ' ')}</option>)}
        </select>
      </label>}
      <p className="text-on-surface-variant">You’ll handle these steps in your Due Steps Queue. Emails require your review and send.</p>
      {message && <p role="alert" className="text-error">{message}</p>}
      <Button type="submit" disabled={!chosen || saving}>{saving ? 'Enrolling…' : Object.keys(restarts).length ? 'Confirm restart and retry' : selection ? 'Enroll ' + (remaining ?? selection.ids).length + ' selected' : 'Confirm enrollment'}</Button>
    </fieldset>
  </form>;
  return onClose ? <Modal open onClose={close} title="Enroll in Cadence">{form}</Modal> : form;
}
