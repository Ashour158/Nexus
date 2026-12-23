'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Clock3, MailCheck, PauseCircle, Plus, RefreshCw, Route, Send, Users } from 'lucide-react';
import { DueStepsQueue } from '@/components/cadences/DueStepsQueue';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import {
  CRMCard,
  CRMEmptyState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';

type Cadence = {
  id: string;
  name: string;
  objectType: 'CONTACT' | 'LEAD';
  stepCount?: number;
  enrollmentCount?: number;
  isActive: boolean;
  archivedAt?: string | null;
  description?: string | null;
};

export default function CadencesPage() {
  const qc = useQueryClient();
  const readSteps = useAuthStore(s => s.hasPermission('activities:read'));
  const enroll = useAuthStore(s => s.hasPermission('activities:create') && (s.hasPermission('leads:read') || s.hasPermission('contacts:read')));
  const manage = useAuthStore(s => s.hasPermission('settings:update') && s.hasPermission('settings:read'));
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [objectType, setObjectType] = useState<'CONTACT' | 'LEAD'>('CONTACT');
  const [status, setStatus] = useState('ALL');
  const [filter, setFilter] = useState<'ALL' | 'CONTACT' | 'LEAD'>('ALL');

  const cadences = useQuery({
    queryKey: ['cadences'],
    queryFn: () => apiClients.cadence.get<Cadence[]>('/cadences'),
    enabled: manage,
    retry: false,
  });

  const create = useMutation({
    mutationFn: () =>
      apiClients.cadence.post('/cadences', {
        name: name.trim(),
        description: description.trim() || undefined,
        objectType,
        exitOnReply: true,
        exitOnMeeting: true,
        steps: [{ position: 0, type: 'WAIT', delayDays: 0 }],
      }),
    onSuccess: async () => {
      setName('');
      setDescription('');
      await qc.invalidateQueries({ queryKey: ['cadences'] });
    },
  });

  const toggle = useMutation({
    mutationFn: ({ id, isActive }: { id: string; isActive: boolean }) =>
      apiClients.cadence.patch(`/cadences/${id}`, { isActive }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ['cadences'] }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => apiClients.cadence.delete(`/cadences/${id}`),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ['cadences'] }),
  });

  const rows = useMemo(() => cadences.data ?? [], [cadences.data]);
  const filteredRows = useMemo(
    () => rows.filter((row) => (filter === 'ALL' || row.objectType === filter) &&
      (status === 'ALL' || status === (row.archivedAt ? 'Archived' : row.isActive ? 'Active' : 'Paused'))),
    [filter, rows, status]
  );
  const active = useMemo(() => rows.filter((row) => row.isActive).length, [rows]);
  const enrollments = useMemo(() => rows.reduce((sum, row) => sum + (row.enrollmentCount ?? 0), 0), [rows]);
  if (!readSteps && !manage) return <p role="alert">Ask your workspace administrator for activity access to view cadence steps.</p>;
  const leadCadences = rows.filter((row) => row.objectType === 'LEAD').length;
  const contactCadences = rows.filter((row) => row.objectType === 'CONTACT').length;

  return (
    <CRMModuleShell>
      <CRMPageHeader
        eyebrow="Engagement engine"
        icon={Route}
        title="Cadence Sequences"
        description="Work through your due calls, emails and tasks in order. Record each outcome to move on."
        badges={
          <span className="rounded-lg bg-surface-container-high px-3 py-2 text-xs font-semibold text-on-surface-variant">
            Reply and meeting exits enabled
          </span>
        }
        metrics={manage && (
          <CRMMetricGrid>
            <CRMMetricCard icon={MailCheck} label="Active" value={active} tone="emerald" />
            <CRMMetricCard icon={Users} label="Enrolled" value={enrollments} tone="blue" />
            <CRMMetricCard icon={Activity} label="Lead flows" value={leadCadences} tone="amber" />
            <CRMMetricCard icon={Clock3} label="Contact flows" value={contactCadences} tone="slate" />
          </CRMMetricGrid>)
        }
        actions={
          <>
            <button
              type="button"
              onClick={() => void qc.invalidateQueries({ queryKey: ['cadences'] })}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low"
            >
              <RefreshCw className="h-4 w-4" />
              Refresh
            </button>
            {readSteps && enroll && <Link href="/cadences/enroll" className="inline-flex h-10 items-center gap-2 rounded-lg bg-[#4f46e5] px-4 text-sm font-bold text-white hover:bg-[#4f46e5]">
              <Send className="h-4 w-4" />
              Quick enroll
            </Link>}
          </>
        }
      />

      {readSteps && <DueStepsQueue />}
      {manage && <>
      <CRMToolbar>
        <div className="grid w-full gap-3 lg:grid-cols-[1.2fr_1.4fr_180px_180px]">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Cadence name"
            className="h-11 rounded-lg border border-outline-variant bg-surface-container-low px-3 text-sm text-on-surface outline-none focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
          />
          <input
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Description"
            className="h-11 rounded-lg border border-outline-variant bg-surface-container-low px-3 text-sm text-on-surface outline-none focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
          />
          <select
            value={objectType}
            onChange={(event) => setObjectType(event.target.value as 'CONTACT' | 'LEAD')}
            className="h-11 rounded-lg border border-outline-variant bg-surface px-3 text-sm text-on-surface outline-none focus:border-primary focus:ring-2 focus:ring-primary/30"
          >
            <option value="CONTACT">Contacts</option>
            <option value="LEAD">Leads</option>
          </select>
          <button
            type="button"
            onClick={() => create.mutate()}
            disabled={!name.trim() || create.isPending}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-[#4f46e5] px-4 text-sm font-bold text-white hover:bg-[#4f46e5] disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            {create.isPending ? 'Creating...' : 'Create'}
          </button>
        </div>
      </CRMToolbar>

      <div className="flex flex-wrap gap-2">
        <select aria-label="Cadence status" value={status} onChange={event => setStatus(event.target.value)} className="rounded-lg border border-outline-variant bg-surface px-3 text-sm">
          <option value="ALL">All statuses</option>
          <option>Active</option><option>Paused</option><option>Archived</option>
        </select>
        {(['ALL', 'CONTACT', 'LEAD'] as const).map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => setFilter(item)}
            className={`rounded-lg px-4 py-2 text-sm font-bold transition ${
              filter === item
                ? 'bg-[#4f46e5] text-white shadow-sm'
                : 'border border-outline-variant bg-surface text-on-surface-variant hover:bg-primary-container hover:text-[#4f46e5]'
            }`}
          >
            {item === 'ALL' ? 'All cadences' : item === 'CONTACT' ? 'Contacts' : 'Leads'}
          </button>
        ))}
      </div>

      <CRMCard title="Sequence Registry" description="Cadence state is controlled here; enrollment execution remains with the cadence service." padded={false}>
        <CRMTableShell className="rounded-none border-0 shadow-none">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead className="bg-surface-container-low text-xs font-bold uppercase tracking-wider text-on-surface-variant">
              <tr>
                <th className="px-5 py-3">Name</th>
                <th className="px-5 py-3">Type</th>
                <th className="px-5 py-3">Steps</th>
                <th className="px-5 py-3">Enrolled</th>
                <th className="px-5 py-3">Status</th>
                <th className="px-5 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {filteredRows.map((row) => (
                <tr key={row.id} className="hover:bg-surface-container-low">
                  <td className="px-5 py-4">
                    <Link href={`/cadences/${row.id}`} className="font-bold text-on-surface hover:text-[#4f46e5]">
                      {row.name}
                    </Link>
                    {row.description ? <p className="mt-1 text-xs text-on-surface-variant">{row.description}</p> : null}
                  </td>
                  <td className="px-5 py-4">
                    <CRMStatusBadge tone={row.objectType === 'LEAD' ? 'amber' : 'blue'}>{row.objectType}</CRMStatusBadge>
                  </td>
                  <td className="px-5 py-4 text-on-surface-variant">{row.stepCount ?? 0}</td>
                  <td className="px-5 py-4 text-on-surface-variant">{row.enrollmentCount ?? 0}</td>
                  <td className="px-5 py-4">
                    <CRMStatusBadge tone={row.isActive ? 'emerald' : 'slate'}>{row.archivedAt ? 'Archived' : row.isActive ? 'Active' : 'Paused'}</CRMStatusBadge>
                  </td>
                  <td className="px-5 py-4 text-right">
                    <div className="inline-flex gap-2">
                      <button
                        type="button"
                        onClick={() => toggle.mutate({ id: row.id, isActive: !row.isActive })}
                        className="inline-flex items-center gap-2 rounded-lg border border-outline-variant bg-surface px-3 py-2 text-xs font-bold text-on-surface hover:bg-surface-container-low"
                      >
                        <PauseCircle className="h-4 w-4" />
                        {row.archivedAt ? 'Restore and resume' : row.isActive ? 'Pause' : 'Resume'}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(row.archivedAt)}
                        onClick={() => remove.mutate(row.id)}
                        className="rounded-lg border border-error/30 bg-surface px-3 py-2 text-xs font-bold text-error hover:bg-error-container"
                      >
                        Archive
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={6}>
                    <CRMEmptyState
                      icon={Route}
                      title={cadences.isLoading ? 'Loading cadences...' : 'No cadences found'}
                      description="Create a contact or lead sequence to start controlled engagement."
                    />
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </CRMTableShell>
      </CRMCard>
      </>}
    </CRMModuleShell>
  );
}
