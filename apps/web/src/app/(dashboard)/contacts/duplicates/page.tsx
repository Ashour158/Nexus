'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useAccount } from '@/hooks/use-accounts';
import { useUsers } from '@/hooks/use-users';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { notify } from '@/lib/toast';

const fields = { firstName: 'First name', lastName: 'Last name', phone: 'Phone', jobTitle: 'Job title' };
type Field = keyof typeof fields;
type Contact = Record<Field, string | null> & { email?: string; accountId?: string; ownerId?: string };
type Member = { recordId: string; data: Contact | null; isMaster?: boolean; score?: number };
type Group = { id: string; records: Member[] };
type Selection = { sourceId: string; value: string };
type Resolution = { groupId: string; masterId?: string; fieldSelections?: Record<string, Selection> };
const pageSize = 20;

function contactLabel(record: Member) {
  const data = record.data;
  if (!data) return 'Unavailable contact';
  return [data.firstName, data.lastName].filter(Boolean).join(' ') || data.email || record.recordId;
}

function confidence(group: Group) {
  const scores = group.records.filter(r => !r.isMaster && typeof r.score === 'number').map(r => r.score!);
  return scores.length ? Math.round(Math.min(...scores) * 100) : null;
}

function MergePreview({ group, onClose, onConfirm, pending, error }: {
  group: Group;
  onClose: () => void;
  onConfirm: (input: Resolution) => void;
  pending: boolean;
  error: Error | null;
}) {
  const [masterId, setMaster] = useState((group.records.find(r => r.isMaster) ?? group.records[0]!).recordId);
  const [selections, setSelections] = useState<Record<string, Selection>>({});
  const master = group.records.find(r => r.recordId === masterId)!;
  const accountId = master.data?.accountId;
  const ownerId = master.data?.ownerId;
  const account = useAccount(accountId ?? '');
  const users = useUsers({ limit: 100 });
  const owner = users.data?.data.find(user => user.id === ownerId);
  const ownerLabel = owner ? [owner.firstName, owner.lastName].filter(Boolean).join(' ') || owner.email : ownerId;

  return (
    <Modal open title="Review merged contact" onClose={() => { if (!pending) onClose(); }} size="lg">
      <div className="space-y-4">
        <p className="text-sm">Keep one contact and move the other records’ linked activities and notes to it. The other {group.records.length === 2 ? 'record' : (group.records.length - 1) + ' records'} will be archived.</p>
        <label className="block text-sm font-medium">Contact to keep
          <select className="mt-1 block w-full rounded-md border border-outline-variant bg-surface p-2"
            value={masterId} disabled={pending} onChange={e => { setMaster(e.target.value); setSelections({}); }}>
            {group.records.map((r, i) => <option key={r.recordId} value={r.recordId}>{i + 1}. {contactLabel(r)} · {r.data?.email || r.recordId} · {r.data?.accountId || 'No company'}</option>)}
          </select>
        </label>
        <div className="space-y-1 rounded-md bg-surface-container-low p-3 text-sm">
          <Link className="font-medium text-primary underline" href={'/contacts/' + encodeURIComponent(masterId)}
            target="_blank" rel="noopener noreferrer">View contact to keep</Link>
          <p>Company · {accountId ? <Link className="text-primary underline" href={'/accounts/' + encodeURIComponent(accountId)}
            target="_blank" rel="noopener noreferrer">{account.data?.name || accountId}</Link> : 'Unavailable'}</p>
          <p>Owner · {ownerLabel || 'Unavailable'}</p>
          <p>Email · {master.data?.email || 'Empty'}</p>
          <p className="text-on-surface-variant">These values stay with the selected contact. Choose which details to keep below.</p>
        </div>
        {(Object.keys(fields) as Field[]).map(field => (
          <label key={field} className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 text-sm">
            {fields[field]}
            <select disabled={pending} className="w-full rounded-md border border-outline-variant bg-surface p-2"
              value={selections[field]?.sourceId ?? masterId}
              onChange={e => {
                const sourceId = e.target.value;
                const next = { ...selections };
                const value = group.records.find(r => r.recordId === sourceId)?.data?.[field];
                if (sourceId === masterId || !value) delete next[field];
                else next[field] = { sourceId, value };
                setSelections(next);
              }}>
              {group.records.map((r, i) => r.recordId === masterId || r.data?.[field] ? (
                <option key={r.recordId} value={r.recordId}>{r.data?.[field] || 'Empty'} · Contact {i + 1}</option>
              ) : null)}
            </select>
          </label>
        ))}
        {error && <p role="alert" className="text-error">{error.message}</p>}
        <div className="flex justify-end gap-3">
          <Button variant="secondary" disabled={pending} onClick={onClose}>Cancel</Button>
          <Button isLoading={pending} onClick={() => onConfirm({ groupId: group.id, masterId, fieldSelections: selections })}>Confirm merge</Button>
        </div>
      </div>
    </Modal>
  );
}

export default function ContactDuplicatesPage() {
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(0);
  const [review, setReview] = useState<Group | null>(null);
  const tenant = useAuthStore(s => s.tenantId);
  const token = useAuthStore(s => s.accessToken);
  const qc = useQueryClient();

  async function request(path: string, method = 'GET', body?: unknown) {
    const res = await fetch('/api/crm/dedup/' + path, {
      method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await res.json();
    if (res.status === 403) throw new Error('Your role cannot review duplicates. Ask your workspace administrator to review these records.');
    if (!res.ok || result.success !== true) throw new Error(result.error?.message || 'Could not complete this action. Refresh the list and try again.');
    return result.data;
  }

  const list = useQuery({
    queryKey: ['dedup', 'groups', 'contact', tenant, page],
    queryFn: async () => {
      const data = await request('groups?entityType=contact&status=pending&limit=' + pageSize + '&offset=' + page * pageSize);
      if (!Array.isArray(data?.groups)) throw new Error('Could not read duplicate groups.');
      return data as { groups: Group[]; total: number };
    },
    retry: false,
  });
  function refresh() {
    for (const key of ['dedup', 'dedup-groups', 'dedup-stats', 'contacts']) void qc.invalidateQueries({ queryKey: [key] });
  }
  const scan = useMutation({
    mutationFn: () => request('scan/contacts', 'POST', {}),
    onSuccess: () => { setPage(0); refresh(); notify.success('Contact scan complete'); },
  });
  const resolve = useMutation({
    mutationFn: ({ groupId, masterId, fieldSelections }: Resolution) => request(
      'groups/' + encodeURIComponent(groupId) + (masterId ? '/merge' : '/dismiss'),
      'POST', masterId ? { masterId, fieldSelections } : {}
    ),
    onSuccess: (_, input) => {
      setReview(null);
      if (page && list.data?.groups.length === 1) setPage(page - 1);
      refresh();
      notify.success(input.masterId ? 'Contacts merged' : 'Group dismissed');
    },
  });
  const pending = scan.isPending || resolve.isPending;
  const groups = list.data?.groups ?? [];
  const visible = groups.filter(group => {
    const score = confidence(group);
    return filter === 'all' || (score !== null && (filter === 'high' ? score > 90 : score <= 90));
  });
  const error = list.error || scan.error || (!review && resolve.error);
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Duplicate contacts</h1>
        <Button isLoading={scan.isPending} disabled={pending || !!review} onClick={() => { resolve.reset(); scan.mutate(); }}>Run duplicate scan</Button>
      </header>
      <p className="text-sm text-on-surface-variant">Scans up to 1,000 recent active contacts. Review matches before merging.</p>
      <div className="flex flex-wrap items-center gap-3 border-y border-outline-variant py-3">
        <select className="rounded-md border border-outline-variant bg-surface p-2" aria-label="Confidence on this page"
          value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="all">All confidence levels</option>
          <option value="high">Over 90%</option>
          <option value="other">90% or lower</option>
        </select>
        {list.data && <span>{visible.length} on this page · {list.data.total} pending</span>}
        <button disabled={pending} className="ms-auto text-primary underline" onClick={() => { scan.reset(); resolve.reset(); void list.refetch(); }}>Refresh</button>
      </div>
      {error && <p role="alert" className="text-error">{error.message}</p>}
      {list.isLoading && <p role="status">Loading matches…</p>}
      {!error && list.data && !visible.length && <p>{groups.length ? 'No matches for this filter on this page.' : 'No pending groups on this page.'}</p>}
      {visible.map(group => (
        <article className="space-y-3 border-b border-outline-variant pb-4" key={group.id}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="me-auto font-semibold">{group.records.length} contacts {confidence(group) !== null && '· ' + confidence(group) + '% match'}</h2>
            <Button variant="secondary" disabled={pending} onClick={() => resolve.mutate({ groupId: group.id })}>Not duplicates</Button>
            <Button disabled={pending || group.records.length < 2 || group.records.some(r => !r.data)}
              onClick={() => { resolve.reset(); setReview(group); }}>Review merge</Button>
          </div>
          <ol className="grid gap-3 sm:grid-cols-2">
            {group.records.map((r, i) => (
              <li key={r.recordId} className="rounded-md bg-surface-container-low p-3 text-sm">
                <strong>{i + 1}. {contactLabel(r)}</strong>
                <p>{r.data?.email || 'No email'} · {r.data?.phone || 'No phone'}</p>
                {r.data?.jobTitle}
              </li>
            ))}
          </ol>
        </article>
      ))}
      {(page > 0 || (list.data?.total ?? 0) > pageSize) && <div className="flex items-center justify-between">
        <Button variant="secondary" disabled={!page || pending} onClick={() => setPage(page - 1)}>Previous</Button>
        <span>Page {page + 1}</span>
        <Button variant="secondary" disabled={(page + 1) * pageSize >= (list.data?.total ?? 0) || pending} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
      {review && <MergePreview group={review} onClose={() => { setReview(null); resolve.reset(); }}
        onConfirm={resolve.mutate} pending={pending} error={resolve.error} />}
    </div>
  );
}
