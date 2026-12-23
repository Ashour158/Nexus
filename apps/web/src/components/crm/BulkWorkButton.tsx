'use client';

import { useI18n } from '@/i18n/provider';

import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { applyWork, type WorkAction, type WorkIssue, type WorkRow } from './bulk-work';

type Props = { module: 'activities' | 'tickets'; rows: WorkRow[] };
type Outcome = { changed: number; issues: WorkIssue[] };

export function BulkWorkButton({ module, rows }: Props) {
  const { t } = useI18n();
  const update = useAuthStore(s => s.hasPermission(module + ':update'));
  const archive = useAuthStore(s => module === 'activities' && s.hasPermission('activities:delete'));
  const qc = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const [snapshot, setSnapshot] = useState<WorkRow[]>([]);
  const [ids, setIds] = useState<string[]>([]);
  const [action, setAction] = useState<WorkAction | ''>('');
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>();
  const [error, setError] = useState('');
  if (!update && !archive) return null;

  function open() {
    setSnapshot(rows.map(({ id, subject, updatedAt }) => ({ id, subject, updatedAt })));
    setIds([]);
    setAction('');
    setConfirmed(false);
    setOutcome(undefined);
    setError('');
    dialog.current?.showModal();
  }

  async function submit() {
    if (busy || !ids.length || !action || (action === 'archive' && (!archive || !confirmed))) return;
    setBusy(true);
    try {
      const result = await applyWork(snapshot.filter(row => ids.includes(row.id)), action, id => {
        const version = snapshot.find(row => row.id === id)?.updatedAt;
        const options = module === 'activities' && version
          ? { headers: { 'If-Match': '"' + new Date(version).toISOString() + '"' } } : undefined;
        const path = '/' + module + '/' + encodeURIComponent(id);
        if (action === 'archive') return apiClients.activities.delete<{ id: string; deleted: boolean }>(path, options);
        return apiClients[module].patch<{ id: string; priority: string }>(path, { priority: action }, options);
      });
      setOutcome(result);
      void qc.invalidateQueries({ queryKey: [module] });
    } catch {
      setError('Check the selection and refresh the list before trying again.');
    } finally {
      setBusy(false);
    }
  }

  return <>
    <button type="button" disabled={!rows.length} onClick={open}
      className="rounded-md border border-outline-variant px-3 py-1.5 text-sm disabled:opacity-50">{t('dailySales.BulkEdit', undefined, 'Bulk edit')}</button>
    <dialog ref={dialog} aria-label="Bulk edit" onCancel={event => { if (busy) event.preventDefault(); }}
      className="m-auto w-[min(32rem,94vw)] rounded-xl bg-surface p-5 text-on-surface shadow-xl backdrop:bg-on-surface/40">
      <h2 className="text-lg font-semibold">{t('dailySales.BulkEdit', undefined, 'Bulk edit')}</h2>
      {outcome ? <div role="status" className="my-4">
        <p>{outcome.changed} of {ids.length} changes confirmed</p>
        <ul className="max-h-[45vh] space-y-2 overflow-auto text-sm">
          {outcome.issues.map(issue => <li key={issue.id}>
            <strong>{issue.subject}</strong> · {issue.reason}
          </li>)}
        </ul>
        {outcome.issues.some(issue => issue.reason === 'Record locked') && <button type="button"
          className="mt-2 underline" onClick={() => {
            setIds(outcome.issues.filter(issue => issue.reason === 'Record locked').map(issue => issue.id));
            setConfirmed(false);
            setOutcome(undefined);
          }}>Review locked rows only</button>}
      </div> : <fieldset disabled={busy} className="my-4 space-y-3 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={ids.length === Math.min(snapshot.length, 100)}
            onChange={e => { setIds(e.target.checked ? snapshot.slice(0, 100).map(r => r.id) : []); setConfirmed(false); }} />
          {snapshot.length > 100 ? 'Select the first 100' : 'Select this page (' + snapshot.length + ')'}
        </label>
        <div className="max-h-[36vh] overflow-auto rounded-lg border border-outline-variant p-2">
          {snapshot.map(row => <label key={row.id} className="flex items-center gap-2 py-1">
            <input type="checkbox" disabled={ids.length >= 100 && !ids.includes(row.id)} checked={ids.includes(row.id)} onChange={e => {
              setIds(e.target.checked ? [...ids, row.id] : ids.filter(id => id !== row.id));
              setConfirmed(false);
            }} />
            <span>{row.subject}</span>
          </label>)}
        </div>
        <select aria-label="Bulk action" value={action} className="w-full rounded border bg-surface p-2"
          onChange={e => { setAction(e.target.value as WorkAction); setConfirmed(false); }}>
          <option value="">Choose an action</option>
          {update && ['LOW', module === 'tickets' ? 'MEDIUM' : 'NORMAL', 'HIGH', 'URGENT'].map(value =>
            <option key={value} value={value}>Set priority to {value}</option>)}
          {archive && <option value="archive">Archive</option>}
        </select>
        {action === 'archive' && <label className="flex items-center gap-2">
          <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
          Archive the {ids.length} selected records
        </label>}
        {error && <p role="alert">{error}</p>}
      </fieldset>}
      <div className="flex justify-end gap-4">
        <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>{outcome ? 'Done' : 'Cancel'}</button>
        {!outcome && <button type="button" disabled={!ids.length || !action || busy || (action === 'archive' && !confirmed)}
          className="rounded-md bg-primary px-3 py-2 text-on-primary disabled:opacity-50" onClick={submit}>
          {busy ? 'Applying…' : 'Apply to ' + ids.length}
        </button>}
      </div>
    </dialog>
  </>;
}
