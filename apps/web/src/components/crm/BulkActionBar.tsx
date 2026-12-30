'use client';

import { EnrollInCadence } from '@/components/cadences/EnrollInCadence';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { useConfirm } from '@/hooks/use-confirm';
import { notify } from '@/lib/toast';
import { ChevronDown, Tag, Trash2, UserCheck, X } from 'lucide-react';

type EntityType = 'contact' | 'deal' | 'lead' | 'account';

interface BulkActionBarProps {
  entityType: EntityType;
  selectedIds: string[];
  onClear: () => void;
  queryKey: unknown[];
  /** Optional owner options; when provided the Reassign action shows a dropdown. */
  ownerOptions?: Array<{ id: string; name: string }>;
}

export function BulkActionBar({ entityType, selectedIds, onClear, queryKey, ownerOptions = [] }: BulkActionBarProps) {
  const canEdit = useAuthStore(s => s.hasPermission(entityType + 's:update'));
  const canReassign = useAuthStore(s => s.roles?.some(role =>
    ['admin', 'super_admin', 'manager', 'sales_manager'].includes(role.toLowerCase())));
  const canDelete = useAuthStore(s => s.hasPermission(entityType + 's:delete'));
  const canEnroll = useAuthStore(s => s.hasPermission('activities:create'));
  const token = useAuthStore((s) => s.accessToken);
  const qc = useQueryClient();
  const { confirm, ConfirmDialog } = useConfirm();
  const [showReassign, setShowReassign] = useState(false);
  const [reassignTo, setReassignTo] = useState('');
  const [tagInput, setTagInput] = useState('');
  const [showTagInput, setShowTagInput] = useState(false);

  const [issues, setIssues] = useState<Array<{ id: string; code: string }>>([]);
  const count = selectedIds.length;

  const action = useMutation({
    mutationFn: async ({ path, body }: { path: 'tag' | 'reassign' | 'delete'; body: Record<string, unknown> }) => {
      const response = await fetch('/api/crm/bulk/' + path, {
        method: 'POST',
        headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
        body: JSON.stringify({ entityType, ids: selectedIds, ...body }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error?.message || 'Request rejected.');
      return result.data;
    },
    onSuccess: result => {
      const completed = result.processed ?? result.deleted ?? result.results?.[entityType + 's'] ?? 0;
      setIssues(Array.isArray(result.skipped) ? result.skipped : []);
      const unchanged = result.unchanged?.[entityType + 's'] ?? 0;
      const summary = unchanged
        ? completed + ' changed, ' + unchanged + ' unchanged (already assigned)'
        : completed + ' records changed';
      if (completed + unchanged === count && !result.skipped?.length) {
        notify.success(summary);
      } else {
        notify.error(unchanged ? summary : completed + ' of ' + count + ' changes confirmed',
          'Review skipped records before retrying.');
      }
      void qc.invalidateQueries({ queryKey });
      setTagInput('');
      setShowTagInput(false);
      onClear();
    },
    onError: error => notify.error('Bulk action failed', error.message),
  });

  if (issues.length) return (
    <section role="status" className="fixed bottom-6 start-1/2 z-40 w-[min(28rem,94vw)] -translate-x-1/2 rounded-xl border border-outline-variant bg-surface p-4 text-sm text-on-surface shadow-xl">
      <h3 className="font-semibold">{issues.length} changes need review</h3>
      <ul className="my-3 max-h-48 overflow-auto">
        {issues.map(issue => <li key={issue.id}><code>{issue.id}</code> · {issue.code === 'LOCKED' ? 'Record locked'
          : issue.code === 'FORBIDDEN' ? 'Unavailable or no access' : 'Unconfirmed. Check before retrying.'}</li>)}
      </ul>
      <button type="button" className="text-primary" onClick={() => setIssues([])}>Dismiss</button>
    </section>
  );

  if (count === 0) return null;

  return (
    <fieldset disabled={action.isPending} className="fixed bottom-6 start-1/2 z-40 flex w-max max-w-[95vw] -translate-x-1/2 flex-wrap items-center gap-3 rounded-2xl bg-slate-900 px-5 py-3 text-white shadow-2xl">
      <div className="flex items-center gap-2">
        <span className="rounded-full bg-primary px-2 py-0.5 text-xs font-bold text-white">{count}</span>
        <span className="text-sm text-slate-100">selected</span>
        <button aria-label="Clear selection" onClick={onClear} className="ms-1 text-white hover:text-slate-200"><X className="h-3.5 w-3.5" /></button>
      </div>
      {canEnroll && entityType === 'contact' && <EnrollInCadence objectType="CONTACT" ids={selectedIds} onDone={onClear} />}
      {canEdit && <>
      <div className="h-6 w-px bg-surface-container-high" />
      <div className="relative">
        <button onClick={() => { setShowTagInput((s) => !s); setShowReassign(false); }} className="flex items-center gap-1.5 text-sm text-slate-100 hover:text-white"><Tag className="h-4 w-4" /> Tag</button>
        {showTagInput && <div className="absolute bottom-full mb-2 start-0 min-w-[220px] rounded-xl bg-surface text-on-surface p-3 shadow-xl"><input autoFocus value={tagInput} onChange={(e) => setTagInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && tagInput.trim() && action.mutate({ path: 'tag', body: { addTags: tagInput.split(',').map(t => t.trim()).filter(Boolean) } })} placeholder="Enter tags" className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm text-on-surface" /></div>}
      </div>
      {canReassign && <div className="relative"><button onClick={() => { setShowReassign((s) => !s); setShowTagInput(false); }} className="flex items-center gap-1.5 text-sm text-slate-100 hover:text-white"><UserCheck className="h-4 w-4" /> Reassign <ChevronDown className="h-3.5 w-3.5" /></button>{showReassign && <div className="absolute bottom-full mb-2 start-0 min-w-[240px] rounded-xl bg-surface text-on-surface p-3 shadow-xl">{ownerOptions.length > 0 ? <select value={reassignTo} onChange={(e) => setReassignTo(e.target.value)} className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm text-on-surface"><option value="">Select owner…</option>{ownerOptions.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select> : <p>No active owners available.</p>}<button disabled={!ownerOptions.some(owner => owner.id === reassignTo)} onClick={() => { if (reassignTo) { action.mutate({ path: 'reassign', body: { toUserId: reassignTo } }); setShowReassign(false); setReassignTo(''); } }} className="mt-2 w-full rounded-lg bg-primary py-1.5 text-sm text-white">Apply</button></div>}</div>}
      </>}
      {canDelete && <button onClick={async () => { if (await confirm(`Remove ${count} ${entityType}(s)? This can be undone by an admin.`, 'Remove Records')) action.mutate({ path: 'delete', body: { hard: false } }); }} className="flex items-center gap-1.5 text-sm text-rose-200 hover:text-white"><Trash2 className="h-4 w-4" /> Remove</button>}
      {ConfirmDialog}
    </fieldset>
  );
}
