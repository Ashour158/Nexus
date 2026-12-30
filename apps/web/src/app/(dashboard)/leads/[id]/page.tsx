'use client';
import { DownloadDocument } from '@/components/documents/DownloadDocument';
import { currencyDigits } from '@/lib/currency';
import { memberLabel } from '@/lib/member-label';
import {RecordFields} from '@/components/crm/record-fields';

import { CallButton } from '@/components/crm/call-button';
import { DetailQuickActions } from '@/components/crm/DetailQuickActions';
import { ComposeEmailButton } from '@/components/communications/ComposeEmailButton';
import { EnrollInCadence } from '@/components/cadences/EnrollInCadence';
import { RecordTab } from '@/components/layout/record-tabs';
import { useParams, useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { useLinkedFiles } from '@/hooks/use-documents';
import { useQuery } from '@tanstack/react-query';
import type { Activity, Note, PaginatedResult } from '@nexus/shared-types';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { useLead, useLeadAiPrediction, useConvertLead, useUpdateLead } from '@/hooks/use-leads';
import { AiPredictionPanel } from '@/components/crm/AiPredictionPanel';
import { DynamicRecordLayout } from '@/components/crm/DynamicRecordLayout';
import { useLeadNotes } from '@/hooks/use-notes';
import { useActivities } from '@/hooks/use-activities';
import { useAccount, useAccounts } from '@/hooks/use-accounts';
import { ContactFormSchema } from '@/lib/customer-input';
import { usePipelines, useStages } from '@/hooks/use-pipelines';
import { api } from '@/lib/api-client';
import { useWorkspaceDate } from '@/hooks/use-workspace-date';
import { cn } from '@/lib/cn';
import { useUsers } from '@/hooks/use-users';
import { useAuthStore } from '@/stores/auth.store';

type LeadTab = 'activities' | 'notes' | 'ai' | 'score' | 'documents' | 'duplicates' | 'governance' | 'conversion';
type AnyRecord = Record<string, unknown>;

interface ScoreBreakdown {
  leadId: string;
  score: number;
  signals?: Record<string, number>;
  factors?: Array<{ name: string; weight: number; contribution: number }>;
}

function unwrapRows<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === 'object' && Array.isArray((value as { data?: unknown }).data)) {
    return (value as { data: T[] }).data;
  }
  return [];
}

export default function LeadDetailPage() {
  const canRead = useAuthStore((s) => process.env.NODE_ENV === 'development' || s.hasPermission('leads:read') || s.hasPermission('leads:*'));
  if (!canRead) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
        <div className="rounded-lg border border-warning/30 bg-warning-container p-6 text-sm text-on-warning-container">
          You do not have permission to view leads.
        </div>
      </div>
    );
  }

  return <LeadDetailPageContent />;
}

function LeadDetailPageContent() {
  const { display: formatDate } = useWorkspaceDate();
  const params = useParams();
  const router = useRouter();
  const leadId = params.id as string;
  const [tab, setTab] = useState<LeadTab>('activities');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const hasPermission = useAuthStore((s) => s.hasPermission);
  const isDevPreview = process.env.NODE_ENV === 'development';
  const canConvert = isDevPreview || hasPermission('leads:convert') || hasPermission('leads:*');
  const canUpdate = isDevPreview || hasPermission('leads:update') || hasPermission('leads:*');
  const leadQuery = useLead(leadId);
  const { data: assignees } = useUsers({ forLead: true });
  const assign = useUpdateLead();
  const editLead = useUpdateLead();
  const [editing, setEditing] = useState(false);
  const [selectedOwner, setSelectedOwner] = useState('');
  const me = useAuthStore(s => s.userId);
  const notesQuery = useLeadNotes(leadId);
  const activitiesQuery = useActivities({ leadId, limit: 50 });

  const aiPredictionQuery = useLeadAiPrediction(leadId, tab === 'ai');

  const scoreQuery = useQuery<ScoreBreakdown>({
    queryKey: ['lead-scores', leadId],
    queryFn: () => api.get<ScoreBreakdown>(`/lead-scores/${leadId}`),
    enabled: Boolean(leadId) && tab === 'score',
  });

  const documentsQuery = useQuery<unknown>({
    queryKey: ['leads', leadId, 'documents'],
    queryFn: () => api.get<unknown>(`/leads/${leadId}/documents`),
    enabled: Boolean(leadId) && tab === 'documents',
  });

  const duplicatesQuery = useQuery<unknown>({
    queryKey: ['leads', leadId, 'duplicates'],
    queryFn: () => api.get<unknown>(`/leads/${leadId}/duplicates`),
    enabled: Boolean(leadId) && tab === 'duplicates',
  });

  const fieldHistoryQuery = useQuery<unknown>({
    queryKey: ['leads', leadId, 'field-history'],
    queryFn: () => api.get<unknown>(`/leads/${leadId}/field-history`),
    enabled: Boolean(leadId) && tab === 'governance',
  });

  const auditQuery = useQuery<unknown>({
    queryKey: ['leads', leadId, 'audit'],
    queryFn: () => api.get<unknown>(`/leads/${leadId}/audit`),
    enabled: Boolean(leadId) && tab === 'governance',
  });

  const outboxQuery = useQuery<unknown>({
    queryKey: ['leads', leadId, 'outbox'],
    queryFn: () => api.get<unknown>(`/leads/${leadId}/outbox`),
    enabled: Boolean(leadId) && tab === 'governance',
  });

  const {uploadDocument, rows:storedFiles, library} = useLinkedFiles('LEAD', leadId, tab === 'documents');

  const lead = leadQuery.data;

  if (leadQuery.isLoading) {
    return (
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="mt-4 h-64" />
      </div>
    );
  }

  if (leadQuery.isError || !lead) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
        <div className="rounded-lg border border-error/30 bg-error-container p-6 text-sm text-error">
          Failed to load lead: {leadQuery.error instanceof Error ? leadQuery.error.message : 'Unknown error'}
        </div>
      </div>
    );
  }

  const tabs: { id: LeadTab; label: string }[] = [
    { id: 'activities', label: 'Activities' },
    { id: 'notes', label: 'Notes' },
    { id: 'ai', label: 'AI Prediction' },
    { id: 'score', label: 'Score' },
    { id: 'documents', label: 'Documents' },
    { id: 'duplicates', label: 'Duplicates' },
    ...(hasPermission('settings:read')?[{ id: 'governance' as const, label: 'Governance' }]:[]),
    { id: 'conversion', label: 'Conversion' },
  ];
  const leadRecord = lead as unknown as AnyRecord;
  const owner = assignees?.data?.find(record => record.id === lead.ownerId);
  const ownerLabel = owner ? [owner.firstName, owner.lastName].filter(Boolean).join(' ') || owner.email
    : lead.ownerId === me ? 'You' : lead.ownerId ? 'Assigned teammate' : 'Unassigned';
  const route = leadRecord.assignment as { territory: string; reason: string; assignedAt: string; nextMatch?: string; dueAt?: string } | undefined;
  const alreadyConverted = Boolean(lead.convertedAt);
  const readiness = {
    identity: Boolean(lead.email || lead.phone),
    companyFit: Boolean(lead.company && leadRecord.industry),
    routing: Boolean(lead.ownerId && !leadRecord.needsAssignment),
    consent: leadRecord.gdprConsent === true && !leadRecord.doNotContact,
  };
  const isReady = readiness.identity && readiness.routing && readiness.consent;

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
      <div className="crm-header mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <RecordTab title={[lead.firstName, lead.lastName].filter(Boolean).join(' ')} />
          <h1 className="text-2xl font-semibold text-on-surface">
            {lead.firstName} {lead.lastName}
          </h1>
          <p className="mt-1 text-sm text-on-surface-variant">
            {lead.company ?? '-'} | Score: {lead.score} | {lead.source}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <CallButton leadId={leadId} defaultNumber={lead.phone} disabled={!readiness.consent || Boolean(leadRecord.doNotCall)} disabledReason="Calling disabled by lead preferences" />
          <DetailQuickActions leadId={leadId} />
          <ComposeEmailButton entityType="lead" entityId={leadId} to={lead.email} disabled={!readiness.consent || Boolean(leadRecord.doNotEmail)} disabledReason="Email disabled by lead preferences" />
          {readiness.consent && !alreadyConverted && <EnrollInCadence objectType="LEAD" ids={[leadId]} />}
          {canConvert && (
            <Button
              onClick={() => setTab('conversion')}
              disabled={alreadyConverted || !isReady}
              title={
                alreadyConverted
                  ? 'This lead has already been converted'
                  : !isReady
                    ? 'Complete the readiness checklist before converting'
                    : undefined
              }
            >
              {alreadyConverted ? 'Converted' : 'Convert'}
            </Button>
          )}
          <Button variant="secondary" onClick={() => router.push('/leads')}>
            Back
          </Button>
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-1">
          <DynamicRecordLayout
            module="lead"
            record={leadRecord}
            labels={{ jobTitle: 'Job Title', ownerId: 'Owner', territoryId: 'Territory', assignedTo: 'Assigned To' }}
            fallback={
              <div className="rounded-xl border border-outline-variant bg-surface p-5">
                <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-on-surface-variant">Lead Profile</h2>
                <dl className="space-y-2 text-sm">
                  <DetailItem label="Code" value={String(leadRecord.code ?? '-')} />
                  <DetailItem label="Email" value={lead.email ?? '-'} />
                  <DetailItem label="Phone" value={lead.phone ?? '-'} />
                  <DetailItem label="Source" value={lead.source} />
                  <DetailItem label="Status" value={<StatusBadge status={lead.status} />} />
                  <DetailItem label="Score" value={String(lead.score)} />
                  <DetailItem label="Rating" value={String(leadRecord.rating ?? '-')} />
                  <DetailItem label="Job Title" value={lead.jobTitle ?? '-'} />
                  <DetailItem label="Company" value={lead.company ?? '-'} />
                  <DetailItem label="Industry" value={String(leadRecord.industry ?? '-')} />
                  <DetailItem label="Website" value={String(leadRecord.website ?? '-')} />
                  {canUpdate && !alreadyConverted && (
                    <div className="space-y-2">
                      <label className="block text-sm">Assign lead to
                        <select className="mt-1 block w-full rounded border p-2 bg-surface" value={selectedOwner}
                          onChange={e => setSelectedOwner(e.target.value)}>
                          <option value="">Choose an owner</option>
                          {me && <option value={me}>Myself</option>}
                          {(assignees?.data ?? []).filter(person => person.id !== me && person.isActive !== false).map(person =>
                            <option key={person.id} value={person.id}>{memberLabel(person)}</option>)}
                        </select>
                      </label>
                      <Button type="button" disabled={!selectedOwner || assign.isPending}
                        onClick={() => assign.mutate({ id: leadId, data: { ownerId: selectedOwner } }, {
                          onSuccess: () => {
                            setSelectedOwner('');
                            if (selectedOwner !== me) router.push('/leads');
                          },
                        })}>Assign owner</Button>
                    </div>
                  )}
                  <DetailItem label={leadRecord.needsAssignment ? 'Custodian' : 'Owner'} value={ownerLabel} />
                  {route ? <>
                    <DetailItem label="Territory" value={route.territory} />
                    <DetailItem label="Assignment reason" value={route.reason} />
                    <DetailItem label="Next matching territory" value={route.nextMatch ?? 'None'} />
                    <DetailItem label="Assigned" value={formatDate(route.assignedAt)} />
                    <DetailItem label="First touch due" value={route.dueAt ? formatDate(route.dueAt) : 'No deadline configured'} />
                  </> : <>
                    <DetailItem label="Routing" value={String(leadRecord.assignmentReason ?? 'No automatic territory assignment recorded')} />
                    <DetailItem label="First touch due" value={leadRecord.firstTouchDueAt ? formatDate(String(leadRecord.firstTouchDueAt)) : 'No deadline configured'} />
                  </>}
                  <DetailItem label="Converted" value={lead.convertedAt ? formatDate(lead.convertedAt) : '-'} />
                  <DetailItem label="Created" value={formatDate(lead.createdAt)} />
                </dl>
              </div>
            }
          />
          <div className="rounded-xl border border-outline-variant bg-surface p-5">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-on-surface-variant">Readiness</h2>
            <div className="space-y-3 text-sm">
              <ReadinessItem label="Identity" ok={readiness.identity} />
              <ReadinessItem label="Company fit" ok={readiness.companyFit} />
              <ReadinessItem label="Routing" ok={readiness.routing} />
              <ReadinessItem label="Consent" ok={readiness.consent} />
              {canUpdate && !alreadyConverted && <div className="mt-3">
                <button type="button" className="font-semibold text-primary" onClick={() => setEditing(!editing)}>
                  {editing ? 'Cancel edit' : 'Edit lead and consent'}
                </button>
                {editing && <form className="grid gap-3 py-3" onSubmit={event => {
                  event.preventDefault();
                  const fields = new FormData(event.currentTarget);
                  editLead.mutate({ id: leadId, data: {
                    ...Object.fromEntries(['company','jobTitle','rating','source']
                      .filter(key => fields.has(key) && String(fields.get(key)).trim() !== String(leadRecord[key] ?? ''))
                      .map(key => [key, String(fields.get(key)).trim() || null])),
                    firstName: String(fields.get('firstName')).trim(),
                    lastName: String(fields.get('lastName')).trim(),
                    ...(fields.get('email') && {email: String(fields.get('email')).trim()}),
                    ...(fields.get('phone') && {phone: String(fields.get('phone')).trim()}),
                    ...(!leadRecord.doNotContact && fields.has('consent') !== (leadRecord.gdprConsent === true) && { gdprConsent: fields.has('consent') }),
                  } }, {onSuccess: () => { setEditing(false); void leadQuery.refetch(); }});
                }}>
                  <label>First name<input className="w-full border p-2" name="firstName" required defaultValue={lead.firstName} /></label>
                  <label>Last name<input className="w-full border p-2" name="lastName" required defaultValue={lead.lastName} /></label>
                  <label>Company<input className="w-full border p-2" name="company" defaultValue={lead.company ?? ''} /></label>
                  <label>Job title<input className="w-full border p-2" name="jobTitle" defaultValue={lead.jobTitle ?? ''} /></label>
                  <label>Rating<select className="w-full border p-2" name="rating" defaultValue={String(leadRecord.rating ?? '')}>
                    <option disabled value="">Choose a rating</option>
                    {['COLD','WARM','HOT'].map(value => <option key={value}>{value}</option>)}
                  </select></label>
                  <label>Source<select className="w-full border p-2" name="source" defaultValue={lead.source}>
                    {['MANUAL','IMPORT','WEB_FORM','EMAIL_CAMPAIGN','SOCIAL_MEDIA','PAID_ADS','REFERRAL','PARTNER','CHAT','EVENT','OTHER'].map(value => <option key={value} value={value}>{value.replaceAll('_', ' ')}</option>)}
                  </select></label>
                  <label>Email<input type="email"  className="w-full border p-2" name="email" defaultValue={lead.email ?? ''} /></label>
                  <label>Phone<input className="w-full border p-2" name="phone" defaultValue={lead.phone ?? ''} /></label>
                  <label><input type="checkbox" name="consent" disabled={Boolean(leadRecord.doNotContact)} defaultChecked={readiness.consent} /> I have verified consent for this lead</label>
                  {Boolean(leadRecord.doNotContact) && <p>Do not contact is active. Consent cannot override this preference.</p>}
                  {editLead.isError && <p role="alert">{editLead.error.message}</p>}
                  <button className="rounded bg-primary p-2 text-on-primary" disabled={editLead.isPending}>Save lead</button>
                </form>}
              </div>}
            </div>
          </div>
        </div>

        <div className="lg:col-span-2">
          <div className="mb-4 flex gap-1 overflow-x-auto border-b border-outline-variant">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={cn(
                  '-mb-px shrink-0 border-b-2 px-3 py-2 text-sm font-medium',
                  tab === t.id
                    ? 'border-outline text-on-surface'
                    : 'border-transparent text-on-surface-variant hover:text-on-surface'
                )}
              >
                {t.label}
              </button>
            ))}
          </div>

          {tab === 'activities' && <ActivitiesTab data={activitiesQuery.data} isLoading={activitiesQuery.isLoading} />}
          {tab === 'notes' && <NotesTab data={notesQuery.data} isLoading={notesQuery.isLoading} />}
          {tab === 'ai' && (
            <AiPredictionPanel
              probability={aiPredictionQuery.data?.probability}
              score={aiPredictionQuery.data?.aiScore}
              insights={aiPredictionQuery.data?.insights}
              isLoading={aiPredictionQuery.isLoading}
              isError={aiPredictionQuery.isError}
              kind="conversion prediction"
            />
          )}
          {tab === 'score' && <ScoreTab data={scoreQuery.data} isLoading={scoreQuery.isLoading} />}
          {tab === 'documents' && (
            <DocumentsTab
              rows={[...storedFiles, ...unwrapRows<AnyRecord>(documentsQuery.data)]}
              isLoading={library.isLoading || documentsQuery.isLoading}
              canUpload={canUpdate}
              isUploading={uploadDocument.isPending}
              onPick={() => fileInputRef.current?.click()}
            />
          )}
          {tab === 'duplicates' && (
            <DuplicatesTab rows={unwrapRows<AnyRecord>(duplicatesQuery.data)} isLoading={duplicatesQuery.isLoading} />
          )}
          {tab === 'governance' && (
            <GovernanceTab
              fieldHistory={unwrapRows<AnyRecord>(fieldHistoryQuery.data)}
              audit={unwrapRows<AnyRecord>(auditQuery.data)}
              outbox={unwrapRows<AnyRecord>(outboxQuery.data)}
              isLoading={fieldHistoryQuery.isLoading || auditQuery.isLoading || outboxQuery.isLoading}
            />
          )}
          {tab === 'conversion' && (
            <ConversionTab
              leadId={leadId}
              lead={lead as unknown as AnyRecord}
              canUpdate={canConvert}
              isReady={isReady}
            />
          )}
        </div>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) uploadDocument.mutate(file);
          event.currentTarget.value = '';
        }}
      />
    </div>
  );
}

function DetailItem({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <dt className="w-28 shrink-0 text-xs uppercase tracking-wider text-on-surface-variant">{label}</dt>
      <dd className="flex-1 text-on-surface">{value}</dd>
    </div>
  );
}

function ReadinessItem({ label, ok }: { label: string; ok: boolean }) {
  return (
    <div className="flex items-center justify-between rounded-lg bg-surface-container-low px-3 py-2">
      <span className="font-medium text-on-surface">{label}</span>
      <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold', ok ? 'bg-success-container text-success' : 'bg-warning-container text-warning')}>
        {ok ? 'Ready' : 'Needs data'}
      </span>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const color =
    status === 'CONVERTED'
      ? 'bg-success-container text-success'
      : status === 'UNQUALIFIED'
        ? 'bg-error-container text-error'
        : status === 'QUALIFIED'
          ? 'bg-primary-container text-primary'
          : 'bg-surface-container-high text-on-surface';
  return <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold', color)}>{status}</span>;
}

function ActivitiesTab({ data, isLoading }: { data: PaginatedResult<Activity> | undefined; isLoading: boolean }) {
  const { display: formatDate } = useWorkspaceDate();
  if (isLoading) return <Skeleton className="h-32" />;
  const items = data?.data ?? [];
  if (items.length === 0) return <EmptyState icon="calendar" title="No activities" description="No activities linked to this lead." />;
  return (
    <div className="space-y-3">
      {items.map((a) => (
        <div key={a.id} className="rounded-lg border border-outline-variant bg-surface p-4">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium text-on-surface">{a.subject}</p>
            <span className="rounded-full bg-surface-container-high px-2 py-0.5 text-[11px] text-on-surface-variant">{a.status}</span>
          </div>
          <p className="mt-1 text-xs text-on-surface-variant">
            {a.type} | {a.dueDate ? formatDate(a.dueDate) : 'No due date'}
          </p>
        </div>
      ))}
    </div>
  );
}

function NotesTab({ data, isLoading }: { data: PaginatedResult<Note> | undefined; isLoading: boolean }) {
  const { display: formatDate } = useWorkspaceDate();
  if (isLoading) return <Skeleton className="h-32" />;
  const notes = data?.data ?? [];
  if (notes.length === 0) return <EmptyState icon="note" title="No notes" description="No notes for this lead." />;
  return (
    <div className="space-y-3">
      {notes.map((note) => (
        <div key={note.id} className="rounded-lg border border-outline-variant bg-surface p-4">
          <p className="whitespace-pre-wrap text-sm text-on-surface">{note.content}</p>
          <div className="mt-2 text-xs text-on-surface-variant">{formatDate(note.createdAt)}</div>
        </div>
      ))}
    </div>
  );
}

function ScoreTab({ data, isLoading }: { data: ScoreBreakdown | undefined; isLoading: boolean }) {
  if (isLoading) return <Skeleton className="h-32" />;
  if (!data) return <EmptyState icon="chart" title="No score data" description="Score breakdown is not available for this lead." />;
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-outline-variant bg-surface p-4">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium text-on-surface">Total Score</span>
          <span className="text-lg font-bold text-on-surface">{data.score}</span>
        </div>
      </div>
      {(Array.isArray(data.factors) ? data.factors : Object.entries(data.signals ?? {})
        .filter(([, points]) => Number.isFinite(points))
        .map(([signal, contribution]) => ({ name: signal.replaceAll('_', ' '), contribution, weight: Math.abs(contribution) / 100 }))).map((f) => (
        <div key={f.name} className="rounded-lg border border-outline-variant bg-surface p-4">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-on-surface">{f.name}</span>
            <span className="text-sm text-on-surface-variant">{f.contribution > 0 ? '+' : ''}{f.contribution}</span>
          </div>
          <div className="mt-2 h-2 w-full rounded-full bg-surface-container-high">
            <div className="h-2 rounded-full bg-surface-container-highest" style={{ width: `${Math.min(100, Math.max(0, f.weight * 100))}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function DocumentsTab({ rows, isLoading, canUpload, isUploading, onPick }: { rows: AnyRecord[]; isLoading: boolean; canUpload: boolean; isUploading: boolean; onPick: () => void }) {
  const { display: formatDate } = useWorkspaceDate();
  if (isLoading) return <Skeleton className="h-32" />;
  return (
    <div className="rounded-xl border border-outline-variant bg-surface">
      <div className="flex items-center justify-between border-b border-outline-variant p-4">
        <div>
          <h3 className="text-sm font-semibold text-on-surface">Lead Documents</h3>
          <p className="text-xs text-on-surface-variant">RFQs, intake files, qualification notes and imported proof.</p>
        </div>
        {canUpload && <Button onClick={onPick} disabled={isUploading}>{isUploading ? 'Uploading' : 'Upload'}</Button>}
      </div>
      {rows.length === 0 ? (
        <div className="p-4"><EmptyState icon="folder" title="No documents" description="Upload files connected to this lead." /></div>
      ) : (
        <div className="divide-y divide-outline-variant">
          {rows.map((doc, index) => (
            <div key={String(doc.id ?? index)} className="flex items-center justify-between p-4 text-sm">
              <div>
                <p className="font-medium text-on-surface">{doc.storageFile === true ? <DownloadDocument id={String(doc.id)} filename={String(doc.fileName)}/> : String(doc.fileName ?? doc.name ?? 'Document')}</p>
                <p className="text-xs text-on-surface-variant">{String(doc.mimeType ?? doc.category ?? 'file')} | {String(doc.fileSize ?? doc.size ?? 0)} bytes</p>
              </div>
              <span className="text-xs text-on-surface-variant">{doc.createdAt ? formatDate(String(doc.createdAt)) : '-'}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function DuplicatesTab({ rows, isLoading }: { rows: AnyRecord[]; isLoading: boolean }) {
  if (isLoading) return <Skeleton className="h-32" />;
  if (rows.length === 0) return <EmptyState icon="verified" title="No duplicates found" description="This lead currently has no matching duplicate signals." />;
  return (
    <div className="space-y-3">
      {rows.map((row, index) => (
        <div key={String(row.id ?? index)} className="rounded-lg border border-warning/30 bg-warning-container p-4">
          <div className="flex items-center justify-between">
            <p className="text-sm font-semibold text-on-surface">{String(row.firstName ?? '')} {String(row.lastName ?? '')}</p>
            <span className="rounded-full bg-surface px-2 py-0.5 text-[11px] font-semibold text-warning">Score {String(row.score ?? '-')}</span>
          </div>
          <p className="mt-1 text-xs text-on-surface-variant">{String(row.email ?? '-')} | {String(row.company ?? '-')}</p>
          <p className="mt-2 text-xs font-medium text-warning">Signals: {Array.isArray(row.duplicateSignals) ? row.duplicateSignals.join(', ') : String(row.matchReason ?? '-')}</p>
        </div>
      ))}
    </div>
  );
}

function GovernanceTab({ fieldHistory, audit, outbox, isLoading }: { fieldHistory: AnyRecord[]; audit: AnyRecord[]; outbox: AnyRecord[]; isLoading: boolean }) {
  if (isLoading) return <Skeleton className="h-48" />;
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      <GovernanceList title="Field History" rows={fieldHistory} primary="fieldName" secondary="newValue" dateKey="changedAt" />
      <GovernanceList title="Audit Trail" rows={audit} primary="action" secondary="actor" dateKey="at" />
      <GovernanceList title="Outbox Events" rows={outbox} primary="type" secondary="status" dateKey="createdAt" />
    </div>
  );
}

function GovernanceList({ title, rows, primary, secondary, dateKey }: { title: string; rows: AnyRecord[]; primary: string; secondary: string; dateKey: string }) {
  const { display: formatDate } = useWorkspaceDate();
  return (
    <div className="rounded-xl border border-outline-variant bg-surface p-4">
      <h3 className="text-sm font-semibold text-on-surface">{title}</h3>
      <div className="mt-3 space-y-3">
        {rows.length === 0 ? <p className="text-xs text-on-surface-variant">No records yet.</p> : rows.slice(0, 8).map((row, index) => (
          <div key={String(row.id ?? index)} className="rounded-lg bg-surface-container-low p-3 text-xs">
            <p className="font-semibold text-on-surface">{String(row[primary] ?? row.description ?? '-')}</p>
            <p className="mt-1 text-on-surface-variant">{String(row[secondary] ?? '-')}</p>
            <p className="mt-1 text-on-surface-variant">{row[dateKey] ? formatDate(String(row[dateKey])) : '-'}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

function ConversionTab({
  leadId,
  lead,
  canUpdate,
  isReady,
}: {
  leadId: string;
  lead: AnyRecord;
  canUpdate: boolean;
  isReady: boolean;
}) {
  const router = useRouter();
  const convert = useConvertLead();
  const pipelinesQuery = usePipelines();
  const pipelines = (pipelinesQuery.data ?? []).filter(p => p.isActive !== false);

  const converted = Boolean(lead.convertedAt);
  const defaultAccount = String(lead.company ?? `${lead.firstName ?? ''} ${lead.lastName ?? ''}`.trim());

  const [accountName, setAccountName] = useState(defaultAccount);
  const [createDeal, setCreateDeal] = useState(true);
  const [dealName, setDealName] = useState(defaultAccount ? `${defaultAccount} Opportunity` : 'New Opportunity');
  const [expectedCloseDate, setExpectedCloseDate] = useState('');
  const [accountFields,setAccountFields]=useState<Record<string,unknown>>({});
  const [contactFields,setContactFields]=useState<Record<string,unknown>>({});
  const [dealFields,setDealFields]=useState<Record<string,unknown>>({});
  const [dealAmount, setDealAmount] = useState('');
  const [pipelineId, setPipelineId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const customer = lead.customFields as Record<string, unknown> | undefined;
  const person = customer?.customerKind === 'INDIVIDUAL';
  const linked = typeof customer?.linkedAccountId === 'string' ? customer.linkedAccountId : '';
  const [chosen, setAccountId] = useState<string>();
  // The account can have been renamed or be outside the first search page.
  // Only a fresh, authorized detail read can confirm the stored relationship.
  const original = useAccount(!converted && ContactFormSchema.shape.accountId.safeParse(linked).success ? linked : '');
  const accounts = useAccounts({ search: accountName.trim() || undefined, limit: 10,
    customerKind: person ? 'INDIVIDUAL' : 'ORGANIZATION' });
  const candidates = (accounts.isPlaceholderData ? [] : accounts.data?.data ?? []).filter(row=>row.id!==linked);
  if (linked && original.isSuccess && !original.isFetching && original.data.id === linked) {
    candidates.unshift(original.data);
  }
  const eligible = candidates.filter(a=>a.status!=='INACTIVE' && (a.accountKind==='INDIVIDUAL') === person);
  const matches = eligible.filter(a=>a.name.trim().toLowerCase()===accountName.trim().toLowerCase());
  const linkedVisible = eligible.some(row=>row.id===linked);
  const accountId = chosen ?? (linked ? (linkedVisible ? linked : '') :
    matches.length===1 && eligible.includes(matches[0]!) && !person ? matches[0]!.id : '');
  const [stageId, setStageId] = useState('');
  const pipeline = pipelines.find(p => p.id === pipelineId) ?? pipelines.find(p => p.isDefault) ?? pipelines[0];
  const stagesQuery = useStages(createDeal && !converted ? pipeline?.id : null);
  const stages = [...(stagesQuery.data ?? pipeline?.stages ?? [])]
    .filter(s => !s.isWon && !s.isLost && (!s.pipelineId || s.pipelineId === pipeline?.id))
    .sort((a, b) => a.order - b.order);
  const stage = stages.find(s => s.id === stageId) ?? stages[0];

  // Already-converted: show the resulting record links (read-only).
  if (converted) {
    const rows = [
      { label: 'Company', id: lead.convertedToAccountId ?? lead.convertedToId, path: 'accounts' },
      { label: 'Contact', id: lead.convertedToContactId, path: 'contacts' },
      { label: 'Deal', id: lead.convertedToDealId, path: 'deals' },
    ];
    return (
      <div className="rounded-xl border border-outline-variant bg-surface p-5">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-on-surface">Conversion Control</h3>
            <p className="mt-1 text-xs text-on-surface-variant">This lead has been converted into the records below.</p>
          </div>
          <span className="rounded-full bg-success-container px-2 py-0.5 text-[11px] font-semibold text-success">Converted</span>
        </div>
        <dl className="mt-4 grid gap-3 sm:grid-cols-3">
          {rows.map(({ label, id, path }) => (
            <div key={label} className="rounded-lg bg-surface-container-low p-3">
              <dt className="text-xs text-on-surface-variant">{label}</dt>
              <dd className="mt-1 text-sm font-medium text-on-surface">
                {id ? <button type="button" className="text-primary underline" onClick={() => router.push('/' + path + '/' + String(id))}>Open {label.toLowerCase()}</button> : 'No linked record'}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    );
  }

  async function onConvert(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (convert.isPending || !isReady || !canUpdate) return;
    if (createDeal && (!stage || !pipeline)) { setError('Choose an active pipeline with an open stage.'); return; }
    if (linked && !linkedVisible && chosen === undefined) {
      setError(original.isFetching ? 'Wait while we check the original account.' :
        'The original account is unavailable. Choose another account before converting.');
      return;
    }
    if (!accountId && (accounts.isFetching || matches.length > 1 && chosen === undefined)) {
      setError('Wait for company lookup and select the matching company before converting.');
      return;
    }
    if (!accountId && !accountName.trim()) {
      setError('An account name is required.');
      return;
    }
    try {
      const result = await convert.mutateAsync({
        id: leadId,
        accountId: accountId || undefined,
        accountFields:accountId?undefined:accountFields,contactFields,dealFields:createDeal?dealFields:undefined,
        accountName: accountId ? undefined : accountName.trim(),
        createDeal,
        dealName: createDeal ? dealName.trim() || `${accountName.trim()} Opportunity` : undefined,
        expectedCloseDate: createDeal && expectedCloseDate ? new Date(expectedCloseDate).toISOString() : undefined,
        dealAmount: createDeal && dealAmount ? Number(dealAmount) : undefined,
        pipelineId: createDeal ? pipeline?.id : undefined,
        stageId: createDeal ? stage?.id : undefined,
      });
      if (result.dealId) router.push(`/deals/${result.dealId}`);
      else if (result.accountId) router.push(`/accounts/${result.accountId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Conversion failed.');
    }
  }

  const inputClass =
    'w-full rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-outline';

  return (
    <form onSubmit={onConvert} className="rounded-xl border border-outline-variant bg-surface p-5">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-on-surface">Conversion Control</h3>
          <p className="mt-1 text-xs text-on-surface-variant">
            Conversion writes an account, a contact and an optional deal in one governed transaction.
          </p>
        </div>
        <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold', isReady ? 'bg-primary-container text-primary' : 'bg-warning-container text-warning')}>
          {isReady ? 'Ready' : 'Needs data'}
        </span>
      </div>

      {!isReady ? (
        <p className="mt-4 rounded-lg bg-warning-container px-3 py-2 text-xs text-warning">
          Complete Identity, Routing and Consent in the readiness checklist before converting.
        </p>
      ) : null}
      {error ? (
        <p className="mt-4 rounded-lg bg-error-container px-3 py-2 text-xs text-error">{error}</p>
      ) : null}

      <fieldset disabled={!canUpdate || !isReady || convert.isPending} className="mt-4 space-y-4 disabled:opacity-60">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-on-surface-variant">Company name or search</span>
          <input
            className={inputClass}
            value={accountName}
            onChange={(e) => { setAccountName(e.target.value); setAccountId(undefined); }}
            placeholder="Find a company or enter a new name"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-on-surface-variant">{person ? 'Link individual' : 'Link company'}</span>
          <select className={inputClass} value={accountId} disabled={accounts.isPlaceholderData || Boolean(linked && original.isFetching)} onChange={e => setAccountId(e.target.value === '__new' ? '' : e.target.value)}>
            {linked && !linkedVisible && chosen===undefined && <option disabled value="">{original.isFetching ? 'Checking original account…' : 'Original account unavailable'}</option>}
            <option value={linked && !linkedVisible && chosen===undefined ? '__new' : ''}>{person ? 'Create a new individual' : 'Create a new company'}</option>
            {eligible.map(account => <option value={account.id} key={account.id}>{account.name}{account.website ? ' · ' + account.website : ''}</option>)}
          </select>
          {linked && original.isError && <button type="button" className="text-xs text-primary underline" onClick={() => void original.refetch()}>Retry original account lookup</button>}
          {accounts.isError && <span className="text-xs text-warning">Existing companies couldn’t be loaded.</span>}
        </label>
        <label className="flex items-center gap-2 text-sm text-on-surface">
          <input type="checkbox" checked={createDeal} onChange={(e) => setCreateDeal(e.target.checked)} />
          Create a deal from this conversion
        </label>

        {createDeal ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block">
              <span>Expected close date</span>
              <input className={inputClass} type="date" value={expectedCloseDate} required
                onChange={e => setExpectedCloseDate(e.target.value)} />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-on-surface-variant">Deal name</span>
              <input className={inputClass} value={dealName} onChange={(e) => setDealName(e.target.value)} />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-on-surface-variant">Deal amount {pipeline?.currency}</span>
              <input
                className={inputClass}
                type="number"
                min="0"
                step={10 ** -currencyDigits(pipeline?.currency || 'USD')}
                value={dealAmount}
                onChange={(e) => setDealAmount(e.target.value)}
                placeholder="0"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-on-surface-variant">Pipeline</span>
              <select required className={inputClass} value={pipeline?.id ?? ''} onChange={e => { setPipelineId(e.target.value); setStageId(''); }}>
                {pipelines.map(p => <option value={p.id} key={p.id}>{p.name} · {p.currency}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-on-surface-variant">Starting stage</span>
              <select required className={inputClass} value={stage?.id ?? ''} onChange={e => setStageId(e.target.value)}>
                {stages.map(s => <option value={s.id} key={s.id}>{s.name}</option>)}
              </select>
            </label>
            {!stage && !pipelinesQuery.isLoading && !stagesQuery.isLoading && (
              <p role="alert" className="text-sm text-warning sm:col-span-2">
                {pipelinesQuery.isError || stagesQuery.isError ? 'Couldn’t load pipeline stages.' : 'Select an active pipeline with an open stage, or convert without a deal.'}
              </p>
            )}
          </div>
        ) : null}
        {!accountId&&<RecordFields entity="account" value={accountFields} onChange={setAccountFields}/>}
        <RecordFields entity="contact" value={contactFields} onChange={setContactFields}/>
        {createDeal&&<RecordFields entity="deal" value={dealFields} onChange={setDealFields}/>}
      </fieldset>

      <div className="mt-6 flex items-center justify-end">
        <Button type="submit" disabled={!canUpdate || !isReady || convert.isPending || (createDeal && !stage)} isLoading={convert.isPending}>
          Convert lead
        </Button>
      </div>
      {!canUpdate ? (
        <p className="mt-3 text-xs text-warning">Your role can view this conversion logic but cannot execute conversion.</p>
      ) : null}
    </form>
  );
}
