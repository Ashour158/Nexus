'use client';
import { ModuleGate } from '@/components/layout/module-gate';
import { accessDenied } from '@/lib/access-denied';
import { PermissionDenied } from '@/components/ui/permission-denied';


import { useMarketingCopy } from '@/components/campaigns/use-marketing-copy';

import { useQuery } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { journeyOptions, type JourneyOption } from '@/lib/journey-options';
import { usePreviewSegment, useSegments } from '@/hooks/use-marketing';
import { useState, useEffect } from 'react';
import Link from 'next/link';
import { useAuthStore } from '@/stores/auth.store';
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
  return <ModuleGate path="/campaigns/journeys"><JourneysPageContent /></ModuleGate>;
}

function JourneysPageContent() {
  const { tr, locale, explain } = useMarketingCopy();
  const tenantId = useAuthStore(s => s.tenantId);
  const userId = useAuthStore(s => s.userId);
  const canCreate = useAuthStore(s => s.hasPermission('campaigns:create'));
  const canLaunch = useAuthStore(s => s.hasPermission('campaigns:update'));
  const canBuild = useAuthStore(s => s.hasPermission('workflows:create') && s.hasPermission('workflows:read'));
  const draftKey = tenantId && userId ? `journey-draft:${tenantId}:${userId}` : null;
  const journeys = useJourneys();
  const [filters, setFilters] = useState<Record<string,string>>({});
  const campaigns = useQuery({
    queryKey: ['marketing-journey-campaigns',tenantId,userId],
    queryFn: ({signal})=>journeyOptions(page => apiClients.campaigns.get<JourneyOption[]>('/campaigns',{params:{page,limit:100}}),signal),
  });
  const segments = useSegments();
  const preview = usePreviewSegment();
  const workflows = useQuery({
    queryKey: ['campaign-journey-picker', tenantId, userId],
    queryFn: ({signal})=>journeyOptions(page=>apiClients.workflow.get<JourneyOption[]>('/journeys', {params:{picker:'campaign',page,limit:100}}),signal),
    retry: false,
  });
  const [selected, setSelected] = useState<string | null>(null);
  const enrollments = useJourneyEnrollments(selected);
  const launch = useLaunchJourney();
  const refresh = useRefreshJourney();
  const create = useCreateJourney();

  const [name, setName] = useState('');
  const [campaignId, setCampaignId] = useState('');
  const [workflowJourneyId, setWorkflowJourneyId] = useState('');
  const [segmentId, setSegmentId] = useState('');

  useEffect(() => {
    if (!draftKey) return;
    try {
      const draft = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null');
      if (!draft || draft.until < Date.now()) return;
      setName(draft.name);
      setCampaignId(draft.campaignId);
      setWorkflowJourneyId(draft.workflowJourneyId);
      setSegmentId(draft.segmentId);
    } catch { /* Storage may be unavailable in private browsing. */ }
  }, [draftKey]);
  function saveDraft() {
    if (!draftKey) return;
    try {
      sessionStorage.setItem(draftKey, JSON.stringify({
        name, campaignId, workflowJourneyId, segmentId, until: Date.now() + 3600000,
      }));
    } catch { /* Navigation remains available without storage. */ }
  }

  const selectedSegment = segments.data?.find(s=>s.id===segmentId);
  const totalEnrolled = (journeys.data ?? []).reduce((sum, j) => sum + (j.enrolledCount ?? 0), 0);
  const active = (journeys.data ?? []).filter((j) => j.status === 'ACTIVE').length;

  if (accessDenied(journeys.error)) return <PermissionDenied />;
  return (
    <div className="space-y-6">
      <CRMPageHeader
        icon={Route}
        eyebrow={tr('Marketing')}
        title={tr('Journeys')}
        description={tr('A journey hands a segment to the workflow engine, which runs the steps. Launching enrolls the people the segment actually selected.')}
      />

      <CRMMetricGrid>
        <CRMMetricCard icon={Route} label={tr('Journeys')} value={journeys.data?.length ?? 0} />
        <CRMMetricCard icon={Play} label={tr('Active')} value={active} />
        <CRMMetricCard icon={Users} label={tr('People enrolled')} value={totalEnrolled} note={tr('across all launches')} />
      </CRMMetricGrid>

      <div className="grid gap-6 lg:grid-cols-2">
        {canCreate ? <CRMCard title={tr('New journey')} description={tr('Point it at a campaign, a segment and the workflow journey that runs the steps.')}>
          <div className="space-y-3">
            <div>
              <label className="text-xs text-slate-500">{tr('Name')}</label>
              <input
                className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={tr('CTO nurture')}
              />
            </div>
            <div>
              {campaigns.isError || segments.isError || workflows.isError ? <p role="alert">{tr('Some choices are unavailable. Ask your administrator to check marketing and journey access.')}</p> : null}
              {(campaigns.isError || workflows.isError) && <p role="alert">{tr('Could not load choices.')} <button type="button" onClick={()=>{void campaigns.refetch();void workflows.refetch();}}>{tr('Retry')}</button></p>}
              {[
                {href:'/campaigns/new', link:'Create campaign', label:'Campaign', value:campaignId, set:setCampaignId, options:campaigns.data},
                {href:canBuild ? '/command-center' : null, link:'Activate a contact journey with the Marketing campaign enrollment trigger', label:'Active workflow journey', value:workflowJourneyId, set:setWorkflowJourneyId, options:workflows.data},
                {href:'/campaigns/segments', link:'Create contact segment', label:'Audience segment', value:segmentId, set:setSegmentId, options:segments.data?.filter(s=>s.status!=='ARCHIVED' && s.module==='CONTACT')},
              ].map(({label,value,set,options,href,link})=><div key={label} className="mb-3 text-sm">
                {options && options.length>10 && <input type="search" aria-label={tr('Search')+' '+tr(label)} placeholder={tr('Search')+' '+tr(label)}
                  className="mb-1 block w-full rounded border p-2" value={filters[label]??''}
                  onChange={e=>setFilters({...filters,[label]:e.target.value})}/>}
                <label>{tr(label)}
                <select className="mt-1 w-full rounded-md border bg-surface p-2" value={value} onChange={e=>{preview.reset();set(e.target.value)}}>
                  <option value="">{tr(options?.length === 0?'No available choices':'Select…')}</option>
                  {options?.filter(o=>o.id===value || o.name.toLocaleLowerCase().includes((filters[label]??'').trim().toLocaleLowerCase())).map(o=><option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
                </label>
                {!options?.length && (href
                  ? <Link className="text-primary underline" href={href} onClick={saveDraft}>{tr(link)}</Link>
                  : <p>{tr('Ask a workflow administrator to create and activate a journey.')}</p>)}
              </div>)}
              {selectedSegment && <div className="rounded border p-3 text-sm">
                <p>{selectedSegment.lastEvaluatedAt ? selectedSegment.lastMemberCount+' '+tr('saved members') : tr('Evaluate this segment before launch.')}</p>
                <button type="button" className="underline" disabled={preview.isPending} onClick={()=>preview.mutate(selectedSegment.definition)}>{tr('Preview audience without enrolling')}</button>
                {preview.data && <p role="status">{preview.data.matched} {tr('of')} {preview.data.candidates} {tr('match the current criteria. Delivery eligibility is checked separately.')}</p>}
                {preview.error && <p role="alert">{tr('Audience preview unavailable. Check the segment and retry.')}</p>}
              </div>}
            </div>
            <button
              className="rounded-md bg-slate-900 px-3 py-2 text-sm text-white disabled:opacity-50"
              disabled={!name.trim() || !campaignId || !workflowJourneyId || !selectedSegment || !campaigns.data?.some(c=>c.id===campaignId) || !workflows.data?.some(w=>w.id===workflowJourneyId) || create.isPending}
              onClick={() =>
                create.mutate(
                  {
                    name: name.trim(),
                    campaignId: campaignId.trim(),
                    workflowJourneyId: workflowJourneyId.trim(),
                    segmentId: segmentId.trim() || undefined,
                  },
                  { onSuccess: () => { setName(''); if (draftKey) try { sessionStorage.removeItem(draftKey); } catch { /* private browsing */ } } }
                )
              }
            >
              {tr('Create journey')}
            </button>
            {create.error && <p className="text-sm text-red-600">{explain(create.error)}</p>}
          </div>
        </CRMCard> : <p>{tr('Ask your workspace administrator for permission to create journeys.')}</p>}

        <CRMCard title={tr('Journeys')} description={tr('Launch one to enroll its audience in the engine.')}>
          {journeys.isLoading && <p className="text-sm text-slate-500">{tr('Loading…')}</p>}
          {journeys.error && <CRMErrorState description={explain(journeys.error)} />}
          {journeys.data && journeys.data.length === 0 && (
            <CRMEmptyState icon={Route} title={tr('No journeys yet')} description={tr('Create one on the left.')} />
          )}
          <div className="space-y-3">
            {(journeys.data ?? []).map((journey) => {
              const audience = segments.data?.find(row => row.id === journey.segmentId);
              const evaluatedAt = audience?.lastEvaluatedAt;
              const ready = audience?.status === 'ACTIVE' && audience.module === 'CONTACT' &&
                !!evaluatedAt && audience.lastMemberCount > 0;
              return (
              <div key={journey.id} className="rounded-md border border-slate-200 p-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-medium text-slate-900">{journey.name}</p>
                    <p className="text-xs text-slate-500">
                      {campaigns.data?.find(c=>c.id===journey.campaignId)?.name ?? tr('Campaign unavailable')} · {workflows.data?.find(w=>w.id===journey.workflowJourneyId)?.name ?? tr('Workflow unavailable')} · {segments.data?.find(s=>s.id===journey.segmentId)?.name ?? tr('Audience unavailable')}
                    </p>
                  </div>
                  <CRMStatusBadge tone={STATUS_TONE[journey.status] ?? 'slate'}>{tr(journey.status)}</CRMStatusBadge>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-slate-500">
                  <span>{journey.enrolledCount} {tr('enrolled')}</span>
                  {canLaunch && (ready ? <span>{audience?.lastMemberCount} {tr('saved members')}</span> :
                    <Link href="/campaigns/segments" className="underline">{tr('Evaluate this segment before launch.')}</Link>)}
                  {canLaunch && <button
                    className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1"
                    onClick={() => evaluatedAt && launch.mutate({ id: journey.id, evaluatedAt })}
                    disabled={!ready || launch.isPending || journey.status === 'ARCHIVED' || journey.status === 'PAUSED'}
                  >
                    <Play className="h-3 w-3" /> {tr('Launch')}
                  </button>}
                  <button
                    className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1"
                    onClick={() => refresh.mutate(journey.id)}
                    disabled={refresh.isPending}
                  >
                    <RefreshCw className="h-3 w-3" /> {tr('Refresh from engine')}
                  </button>
                  <button className="underline" onClick={() => setSelected(journey.id)}>
                    {tr('View enrollments')}
                  </button>
                </div>
              </div>
            );})}
          </div>
          {launch.error && <p className="mt-2 text-sm text-red-600">{explain(launch.error)}</p>}
          {refresh.error && <p className="mt-2 text-sm text-red-600">{explain(refresh.error)}</p>}
        </CRMCard>
      </div>

      {selected && (
        <CRMCard title={tr('Enrollments')} description={tr('Where each person actually is in the workflow engine.')}>
          {enrollments.isLoading && <p className="text-sm text-slate-500">{tr('Loading…')}</p>}
          {accessDenied(enrollments.error) ? <PermissionDenied /> : enrollments.error && <CRMErrorState description={explain(enrollments.error)} />}
          {enrollments.data && enrollments.data.length === 0 && (
            <CRMEmptyState icon={Users} title={tr('Nobody enrolled yet')} description={tr('Launch the journey to enroll its audience.')} />
          )}
          {enrollments.data && enrollments.data.length > 0 && (
            <CRMTableShell>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-start text-xs uppercase text-slate-500">
                    <th className="py-2">{tr('Person')}</th>
                    <th className="py-2">{tr('Status')}</th>
                    <th className="py-2">{tr('Enrolled')}</th>
                  </tr>
                </thead>
                <tbody>
                  {enrollments.data.map((row) => (
                    <tr key={row.id} className="border-t border-slate-100">
                      <td className="py-2">{row.contactName
                        ? <a className="underline" href={`/contacts/${encodeURIComponent(row.entityId)}`}>{row.contactName}</a>
                        : tr('Contact unavailable')}</td>
                      <td className="py-2">
                        <CRMStatusBadge tone={ENROLLMENT_TONE[row.status] ?? 'slate'}>{tr(row.status)}</CRMStatusBadge>
                        {row.error && <p className="text-xs text-red-600">{row.error}</p>}
                      </td>
                      <td className="py-2 text-xs text-slate-500">{new Date(row.enrolledAt).toLocaleString(locale)}</td>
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
