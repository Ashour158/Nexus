'use client';

import { useState } from 'react';
import { Play, RefreshCw, Route, Users } from 'lucide-react';
import {
  useCreateJourney,
  useJourneyEnrollments,
  useJourneys,
  useLaunchJourney,
  useRefreshJourney,
} from '@/hooks/use-marketing';
import {
  CRMCard,
  CRMEmptyState,
  CRMErrorState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMPageHeader,
  CRMStatusBadge,
  CRMTableShell,
} from '@/components/ui/crm';

const STATUS_TONE: Record<string, 'emerald' | 'amber' | 'slate'> = {
  ACTIVE: 'emerald',
  PAUSED: 'amber',
  DRAFT: 'slate',
  ARCHIVED: 'slate',
};

const ENROLLMENT_TONE: Record<string, 'emerald' | 'amber' | 'rose' | 'slate'> = {
  ACTIVE: 'emerald',
  COMPLETED: 'emerald',
  EXITED: 'slate',
  FAILED: 'rose',
};

export default function JourneysPage() {
  const journeys = useJourneys();
  const [selected, setSelected] = useState<string | null>(null);
  const enrollments = useJourneyEnrollments(selected);
  const launch = useLaunchJourney();
  const refresh = useRefreshJourney();
  const create = useCreateJourney();

  const [name, setName] = useState('');
  const [campaignId, setCampaignId] = useState('');
  const [workflowJourneyId, setWorkflowJourneyId] = useState('');
  const [segmentId, setSegmentId] = useState('');

  const totalEnrolled = (journeys.data ?? []).reduce((sum, j) => sum + (j.enrolledCount ?? 0), 0);
  const active = (journeys.data ?? []).filter((j) => j.status === 'ACTIVE').length;

  return (
    <div className="space-y-6">
      <CRMPageHeader
        icon={Route}
        eyebrow="Marketing"
        title="Journeys"
        description="A journey hands a segment to the workflow engine, which runs the steps. Launching enrolls the people the segment actually selected."
      />

      <CRMMetricGrid>
        <CRMMetricCard icon={Route} label="Journeys" value={journeys.data?.length ?? 0} />
        <CRMMetricCard icon={Play} label="Active" value={active} />
        <CRMMetricCard icon={Users} label="People enrolled" value={totalEnrolled} note="across all launches" />
      </CRMMetricGrid>

      <div className="grid gap-6 lg:grid-cols-2">
        <CRMCard title="New journey" description="Point it at a campaign, a segment and the workflow journey that runs the steps.">
          <div className="space-y-3">
            <div>
              <label className="text-xs text-slate-500">Name</label>
              <input
                className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="CTO nurture"
              />
            </div>
            <div>
              <label className="text-xs text-slate-500">Campaign id</label>
              <input
                className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm font-mono text-xs"
                value={campaignId}
                onChange={(e) => setCampaignId(e.target.value)}
                placeholder="camp_..."
              />
            </div>
            <div>
              <label className="text-xs text-slate-500">Workflow journey id</label>
              <input
                className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm font-mono text-xs"
                value={workflowJourneyId}
                onChange={(e) => setWorkflowJourneyId(e.target.value)}
                placeholder="the journey in the workflow engine"
              />
            </div>
            <div>
              <label className="text-xs text-slate-500">Segment id (the audience)</label>
              <input
                className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm font-mono text-xs"
                value={segmentId}
                onChange={(e) => setSegmentId(e.target.value)}
                placeholder="seg_..."
              />
            </div>
            <button
              className="rounded-md bg-slate-900 px-3 py-2 text-sm text-white disabled:opacity-50"
              disabled={!name.trim() || !campaignId.trim() || !workflowJourneyId.trim() || create.isPending}
              onClick={() =>
                create.mutate(
                  {
                    name: name.trim(),
                    campaignId: campaignId.trim(),
                    workflowJourneyId: workflowJourneyId.trim(),
                    segmentId: segmentId.trim() || undefined,
                  },
                  { onSuccess: () => setName('') }
                )
              }
            >
              Create journey
            </button>
            {create.error && <p className="text-sm text-red-600">{create.error.message}</p>}
          </div>
        </CRMCard>

        <CRMCard title="Journeys" description="Launch one to enroll its audience in the engine.">
          {journeys.isLoading && <p className="text-sm text-slate-500">Loading…</p>}
          {journeys.error && <CRMErrorState description={(journeys.error as Error).message} />}
          {journeys.data && journeys.data.length === 0 && (
            <CRMEmptyState icon={Route} title="No journeys yet" description="Create one on the left." />
          )}
          <div className="space-y-3">
            {(journeys.data ?? []).map((journey) => (
              <div key={journey.id} className="rounded-md border border-slate-200 p-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-medium text-slate-900">{journey.name}</p>
                    <p className="text-xs text-slate-500">
                      campaign {journey.campaignId} · engine journey {journey.workflowJourneyId}
                    </p>
                  </div>
                  <CRMStatusBadge tone={STATUS_TONE[journey.status] ?? 'slate'}>{journey.status}</CRMStatusBadge>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-slate-500">
                  <span>{journey.enrolledCount} enrolled</span>
                  <button
                    className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1"
                    onClick={() => launch.mutate(journey.id)}
                    disabled={launch.isPending}
                  >
                    <Play className="h-3 w-3" /> Launch
                  </button>
                  <button
                    className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1"
                    onClick={() => refresh.mutate(journey.id)}
                    disabled={refresh.isPending}
                  >
                    <RefreshCw className="h-3 w-3" /> Refresh from engine
                  </button>
                  <button className="underline" onClick={() => setSelected(journey.id)}>
                    View enrollments
                  </button>
                </div>
              </div>
            ))}
          </div>
          {launch.error && <p className="mt-2 text-sm text-red-600">{launch.error.message}</p>}
          {refresh.error && <p className="mt-2 text-sm text-red-600">{refresh.error.message}</p>}
        </CRMCard>
      </div>

      {selected && (
        <CRMCard title="Enrollments" description="Where each person actually is in the workflow engine.">
          {enrollments.isLoading && <p className="text-sm text-slate-500">Loading…</p>}
          {enrollments.error && <CRMErrorState description={(enrollments.error as Error).message} />}
          {enrollments.data && enrollments.data.length === 0 && (
            <CRMEmptyState icon={Users} title="Nobody enrolled yet" description="Launch the journey to enroll its audience." />
          )}
          {enrollments.data && enrollments.data.length > 0 && (
            <CRMTableShell>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase text-slate-500">
                    <th className="py-2">Person</th>
                    <th className="py-2">Status</th>
                    <th className="py-2">Engine enrollment</th>
                    <th className="py-2">Enrolled</th>
                  </tr>
                </thead>
                <tbody>
                  {enrollments.data.map((row) => (
                    <tr key={row.id} className="border-t border-slate-100">
                      <td className="py-2 font-mono text-xs">{row.entityId}</td>
                      <td className="py-2">
                        <CRMStatusBadge tone={ENROLLMENT_TONE[row.status] ?? 'slate'}>{row.status}</CRMStatusBadge>
                        {row.error && <p className="text-xs text-red-600">{row.error}</p>}
                      </td>
                      <td className="py-2 font-mono text-xs text-slate-500">{row.enrollmentId ?? '—'}</td>
                      <td className="py-2 text-xs text-slate-500">{new Date(row.enrolledAt).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CRMTableShell>
          )}
        </CRMCard>
      )}
    </div>
  );
}
