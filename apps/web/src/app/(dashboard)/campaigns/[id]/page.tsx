'use client';

import { useAuthStore } from '@/stores/auth.store';
import { useUsers } from '@/hooks/use-users';
import { AudienceBuilder } from '@/components/campaigns/AudienceBuilder';
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import {
  ArrowLeft,
  BarChart3,
  FileText,
  Megaphone,
  Send,
  Trash2,
  Users,
} from 'lucide-react';
import { sanitizeHtml } from '@/lib/sanitize-html';
import { Skeleton } from '@/components/ui/skeleton';
import { useConfirm } from '@/components/ui/confirm-dialog';
import {
  useCampaign,
  useUpdateCampaign,
  type Campaign,
  useCampaignMembers,
  useCampaignMetrics,
  useChangeCampaignStatus,
  useDeleteCampaign,
  useRemoveCampaignMember,
  useSendCampaign,
  type CampaignStatus,
  type MemberStatus,
} from '@/hooks/use-campaigns';
import {
  formatPct,
  memberStatusTone,
  statusTone,
  STATUS_TRANSITIONS,
  typeTone,
} from '@/components/campaigns/campaign-ui';
import {
  CRMCard,
  CRMEmptyState,
  CRMErrorState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMStatusBadge,
  CRMTableShell,
} from '@/components/ui/crm';

type Tab = 'overview' | 'members' | 'metrics';

export default function CampaignDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params?.id ?? '';
  const [tab, setTab] = useState<Tab>('overview');

  const { data: campaign, isLoading, isError, refetch } = useCampaign(id);
  const hasPermission = useAuthStore(s=>s.hasPermission);
  const [editing, setEditing] = useState(false);
  const changeStatus = useChangeCampaignStatus();
  const send = useSendCampaign();
  const remove = useDeleteCampaign();
  const { confirm, ConfirmDialog } = useConfirm();

  if (isLoading) {
    return (
      <CRMModuleShell>
        <Skeleton className="h-40 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </CRMModuleShell>
    );
  }

  if (isError || !campaign) {
    return (
      <CRMModuleShell>
        <CRMErrorState
          title="Campaign not found"
          description="This campaign may have been deleted or you may not have access."
          action={
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void refetch()}
                className="inline-flex h-10 items-center rounded-lg border border-error/30 bg-surface px-4 text-sm font-bold text-error hover:bg-error-container"
              >
                Retry
              </button>
              <Link
                href="/campaigns"
                className="inline-flex h-10 items-center rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low"
              >
                Back to campaigns
              </Link>
            </div>
          }
        />
      </CRMModuleShell>
    );
  }

  const nextStates = STATUS_TRANSITIONS[campaign.status] ?? [];
  const missing = [
    campaign.type !== 'EMAIL' && 'email channel',
    !campaign.subject?.trim() && 'subject',
    !campaign.contentHtml?.trim() && 'message body',
    !campaign.memberCount && 'audience',
  ].filter(Boolean);
  const ready = !editing && missing.length === 0 && hasPermission('campaigns:send');
  const canSend =
    campaign.status === 'DRAFT' ||
    campaign.status === 'SCHEDULED' ||
    campaign.status === 'PAUSED' ||
    campaign.status === 'RUNNING';

  return (
    <CRMModuleShell>
      <CRMPageHeader
        eyebrow="Campaign"
        icon={Megaphone}
        title={campaign.name}
        description={campaign.subject ?? 'No subject set.'}
        badges={
          <div className="flex flex-wrap items-center gap-2">
            <CRMStatusBadge tone={typeTone(campaign.type)}>{campaign.type}</CRMStatusBadge>
            <CRMStatusBadge tone={statusTone(campaign.status)}>{campaign.status}</CRMStatusBadge>
            <span className="rounded-lg bg-surface-container-high px-3 py-1 text-xs font-semibold text-on-surface-variant">
              {campaign.memberCount ?? 0} members
            </span>
          </div>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/campaigns"
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </Link>
            {campaign.status === 'DRAFT' && hasPermission('campaigns:update') && !editing &&
              <button type="button" className="rounded-lg border px-3 py-2 font-semibold" onClick={()=>setEditing(true)}>Edit draft</button>}
            {nextStates.filter(to=>to!=='RUNNING' && hasPermission('campaigns:update')).map((to) => (
              <button
                key={to}
                type="button"
                disabled={changeStatus.isPending || editing || (to==='SCHEDULED' && (!ready || !campaign.scheduledAt || Date.parse(campaign.scheduledAt)<=Date.now()))}
                onClick={() => changeStatus.mutate({ id, status: to as CampaignStatus })}
                className="inline-flex h-10 items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface hover:bg-surface-container-low disabled:opacity-50"
              >
                {to}
              </button>
            ))}
            {canSend && hasPermission('campaigns:send') ? (
              <button
                type="button"
                disabled={!ready || send.isPending}
                onClick={async () => {
                  if(await confirm({title:'Send campaign?', description:'Queue this email for eligible members of the saved audience now?', confirmLabel:'Send'})) send.mutate(id);
                }}
                className="inline-flex h-10 items-center gap-2 rounded-lg bg-[#4f46e5] px-4 text-sm font-bold text-white hover:bg-[#4f46e5] disabled:opacity-50"
              >
                <Send className="h-4 w-4" />
                {send.isPending ? 'Sending…' : 'Send'}
              </button>
            ) : null}
            <button
              type="button"
              hidden={!hasPermission('campaigns:delete')}
              disabled={remove.isPending || editing}
              onClick={async () => {
                const ok = await confirm({
                  title: 'Delete campaign',
                  description: 'Delete this campaign? It can be restored via the API.',
                  confirmLabel: 'Delete',
                  danger: true,
                });
                if (ok) remove.mutate(id, { onSuccess: () => router.push('/campaigns') });
              }}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-error/30 bg-surface px-4 text-sm font-bold text-error hover:bg-error-container disabled:opacity-50"
            >
              <Trash2 className="h-4 w-4" />
              Delete
            </button>
          </div>
        }
      />

      {editing && <CampaignEditor campaign={campaign} close={()=>setEditing(false)} />}
      {canSend && <p className="text-sm" role="status">{missing.length ? 'Before sending, add ' + missing.join(', ') + '.' : 'Delivery eligibility is checked again when sending.'} Scheduling requires a future date.</p>}
      <CRMSegmentedControl<Tab>
        value={tab}
        onChange={setTab}
        options={[
          { value: 'overview', label: 'Overview', icon: FileText },
          { value: 'members', label: 'Members', icon: Users },
          { value: 'metrics', label: 'Metrics', icon: BarChart3 },
        ]}
      />

      {tab === 'overview' ? <OverviewTab campaign={campaign} /> : null}
      {tab === 'members' ? <MembersTab campaignId={id} frozen={!!campaign.startedAt || !['DRAFT', 'SCHEDULED'].includes(campaign.status)} /> : null}
      {tab === 'metrics' ? <MetricsTab campaignId={id} /> : null}
      {ConfirmDialog}
    </CRMModuleShell>
  );
}

// ─── Overview ───────────────────────────────────────────────────────────────

function CampaignEditor({campaign,close}:{campaign:Campaign;close:()=>void}){
  const update=useUpdateCampaign();
  const [name,setName]=useState(campaign.name);
  const [subject,setSubject]=useState(campaign.subject??'');
  const [html,setHtml]=useState(campaign.contentHtml??'');
  const [sender,setSender]=useState(campaign.fromEmail??'');
  const initial=campaign.scheduledAt?new Date(campaign.scheduledAt):null;
  const [schedule,setSchedule]=useState(initial?new Date(initial.getTime()-initial.getTimezoneOffset()*60000).toISOString().slice(0,16):'');
  const style="mt-1 block w-full rounded border bg-surface p-2";
  return <CRMCard title="Edit draft">
    <form className="grid gap-4 text-sm" onSubmit={e=>{
      e.preventDefault();
      update.mutate({id:campaign.id,data:{name:name.trim(),subject:subject.trim(),contentHtml:html,fromEmail:sender.trim()||undefined,scheduledAt:schedule?new Date(schedule).toISOString():undefined}},{onSuccess:close});
    }}>
      <label>Campaign name<input required className={style} value={name} onChange={e=>setName(e.target.value)}/></label>
      <label>Subject<input className={style} value={subject} onChange={e=>setSubject(e.target.value)}/></label>
      <label>Sender email<input type="email" required={!!campaign.fromEmail} className={style} value={sender} onChange={e=>setSender(e.target.value)}/></label>
      <label>Local schedule<input type="datetime-local" required={!!campaign.scheduledAt} className={style} value={schedule} onChange={e=>setSchedule(e.target.value)}/></label>
      <label>Message body<textarea className={style} rows={6} value={html} onChange={e=>setHtml(e.target.value)}/></label>
      <h3 className="font-semibold">Draft preview</h3>
      <iframe title="Draft preview" sandbox="" className="w-full rounded border" srcDoc={'<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;">'+sanitizeHtml(html)}/>
      <div className="flex gap-4"><button className="rounded bg-primary px-3 py-2 text-white" disabled={update.isPending||!name.trim()}>Save draft</button>
        <button type="button" onClick={close}>Cancel</button></div>
    </form>
  </CRMCard>
}

function OverviewTab({
  campaign,
}: {
  campaign: NonNullable<ReturnType<typeof useCampaign>['data']>;
}) {
  const users = useUsers({limit:100});
  const owner = users.data?.data?.find(user=>user.id===campaign.ownerId);
  const rows: Array<{ label: string; value: string }> = [
    { label: 'Type', value: campaign.type },
    { label: 'Status', value: campaign.status },
    { label: 'Subject', value: campaign.subject || '—' },
    { label: 'From name', value: campaign.fromName || '—' },
    { label: 'From email', value: campaign.fromEmail || '—' },
    {
      label: 'Scheduled at',
      value: campaign.scheduledAt ? new Date(campaign.scheduledAt).toLocaleString() : '—',
    },
    {
      label: 'Started at',
      value: campaign.startedAt ? new Date(campaign.startedAt).toLocaleString() : '—',
    },
    {
      label: 'Completed at',
      value: campaign.completedAt ? new Date(campaign.completedAt).toLocaleString() : '—',
    },
    { label: 'Owner', value: owner ? [owner.firstName,owner.lastName].join(' ') : 'Owner unavailable' },
    { label: 'Created', value: new Date(campaign.createdAt).toLocaleString() },
  ];

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
      <CRMCard title="Content preview">
        {campaign.contentHtml ? (
          <div className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
            <div
              className="prose prose-sm max-w-none text-on-surface"
              // Tenant-authored content is sanitized to strip scripts/handlers.
              dangerouslySetInnerHTML={{ __html: sanitizeHtml(campaign.contentHtml) }}
            />
          </div>
        ) : (
          <CRMEmptyState
            icon={FileText}
            title="No content yet"
            description="This campaign has no HTML content configured."
          />
        )}
      </CRMCard>

      <CRMCard title="Details">
        <dl className="divide-y divide-outline-variant">
          {rows.map((r) => (
            <div key={r.label} className="flex items-start justify-between gap-4 py-2.5">
              <dt className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                {r.label}
              </dt>
              <dd className="max-w-[60%] break-words text-right text-sm text-on-surface">
                {r.value}
              </dd>
            </div>
          ))}
        </dl>
      </CRMCard>
    </div>
  );
}

// ─── Members ──────────────────────────────────────────────────────────────

function MembersTab({ campaignId, frozen }: { campaignId: string; frozen: boolean }) {
  const { data: members, isLoading, isError, refetch } = useCampaignMembers(campaignId);
  const removeMember = useRemoveCampaignMember();
  const rows = members ?? [];

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <CRMCard title="Members" description={`${rows.length} loaded`} padded={false}>
        {isError ? (
          <div className="p-5">
            <CRMErrorState
              title="Unable to load members"
              action={
                <button
                  type="button"
                  onClick={() => void refetch()}
                  className="inline-flex h-10 items-center rounded-lg border border-error/30 bg-surface px-4 text-sm font-bold text-error hover:bg-error-container"
                >
                  Retry
                </button>
              }
            />
          </div>
        ) : (
          <CRMTableShell className="rounded-none border-0 shadow-none">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead className="bg-surface-container-low text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                <tr>
                  <th className="px-5 py-3">Email</th>
                  <th className="px-5 py-3">Entity</th>
                  <th className="px-5 py-3">Status</th>
                  <th className="px-5 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {rows.map((m) => (
                  <tr key={m.id} className="hover:bg-surface-container-low">
                    <td className="px-5 py-3 font-medium text-on-surface">{m.email}</td>
                    <td className="px-5 py-3">
                      <CRMStatusBadge tone={m.entityType === 'LEAD' ? 'amber' : 'blue'}>
                        {m.entityType}
                      </CRMStatusBadge>
                    </td>
                    <td className="px-5 py-3">
                      <CRMStatusBadge tone={memberStatusTone(m.status as MemberStatus)}>
                        {m.status}
                      </CRMStatusBadge>
                    </td>
                    <td className="px-5 py-3 text-right">
                      <button
                        type="button"
                        disabled={frozen || removeMember.isPending || m.status !== 'PENDING'}
                        onClick={() =>
                          removeMember.mutate({ id: campaignId, memberId: m.id })
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-error/30 bg-surface px-3 py-1.5 text-xs font-bold text-error hover:bg-error-container disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={4}>
                      <CRMEmptyState
                        icon={Users}
                        title={isLoading ? 'Loading members…' : 'No members yet'}
                        description="Add contacts or leads, or bulk-import a list of emails."
                      />
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </CRMTableShell>
        )}
      </CRMCard>

      {frozen ? <CRMCard title="Audience locked">Membership is frozen after launch. Opt-outs still apply.</CRMCard> :
        members && !isError ? <AudienceBuilder campaignId={campaignId} existing={members} /> : null}
    </div>
  );
}

// ─── Metrics ──────────────────────────────────────────────────────────────

function MetricsTab({ campaignId }: { campaignId: string }) {
  const { data: metrics, isLoading, isError, refetch } = useCampaignMetrics(campaignId);

  const funnel = useMemo(() => {
    if (!metrics) return [];
    const order: MemberStatus[] = [
      'PENDING',
      'SENT',
      'OPENED',
      'CLICKED',
      'CONVERTED',
      'BOUNCED',
      'UNSUBSCRIBED',
    ];
    return order.map((s) => ({ status: s, count: metrics.counts[s] ?? 0 }));
  }, [metrics]);

  if (isLoading) {
    return <Skeleton className="h-64 w-full rounded-xl" />;
  }

  if (isError || !metrics) {
    return (
      <CRMErrorState
        title="Unable to load metrics"
        action={
          <button
            type="button"
            onClick={() => void refetch()}
            className="inline-flex h-10 items-center rounded-lg border border-error/30 bg-surface px-4 text-sm font-bold text-error hover:bg-error-container"
          >
            Retry
          </button>
        }
      />
    );
  }

  const max = Math.max(1, ...funnel.map((f) => f.count));

  return (
    <div className="space-y-6">
      <CRMMetricGrid className="grid-cols-2 lg:grid-cols-3">
        {metrics.attribution && <div className="col-span-full text-sm">
          <strong>{metrics.attribution.sourced} wins from the last eligible click</strong> · {metrics.attribution.influenced} other wins influenced
          <div>{Object.entries(metrics.attribution.revenue).map(([currency, total]) => currency + ' ' + total).join(' · ')}</div>
          {metrics.attribution.unpriced > 0 && <div>{metrics.attribution.unpriced} wins lack confirmed amounts</div>}
        </div>}
        {metrics.audience && <p className="col-span-full text-sm">
          {metrics.audience.added} added · {metrics.audience.removed} removed · {metrics.total} current members
          {metrics.audience.frozen && <> · Audience frozen · {metrics.audience.excluded} excluded at launch</>}
        </p>}
        {metrics.delivery && <p className="col-span-full text-sm text-on-surface-variant" role="status">
          {metrics.delivery.requested} requested · {metrics.delivery.accepted} accepted · {metrics.delivery.suppressed} suppressed · {metrics.delivery.failed} failed · {metrics.delivery.bounced} bounced
        </p>}
        <CRMMetricCard icon={Users} label="Total" value={metrics.total} tone="slate" />
        <CRMMetricCard
          icon={Send}
          label="Accepted by mail service"
          value={formatPct(metrics.rates.deliveryRate)}
          tone="blue"
        />
        <CRMMetricCard
          icon={BarChart3}
          label="Open rate"
          value={formatPct(metrics.rates.openRate)}
          tone="emerald"
        />
        <CRMMetricCard
          icon={BarChart3}
          label="Click rate"
          value={formatPct(metrics.rates.clickRate)}
          tone="blue"
        />
        <CRMMetricCard
          icon={BarChart3}
          label="Conversion rate"
          value={formatPct(metrics.rates.conversionRate)}
          tone="emerald"
        />
        <CRMMetricCard
          icon={BarChart3}
          label="Bounce rate"
          value={formatPct(metrics.rates.bounceRate)}
          tone="rose"
        />
        <CRMMetricCard
          icon={BarChart3}
          label="Unsubscribe rate"
          value={formatPct(metrics.rates.unsubscribeRate)}
          tone="amber"
        />
      </CRMMetricGrid>

      <CRMCard title="Funnel by member status">
        {metrics.total === 0 ? (
          <CRMEmptyState
            icon={BarChart3}
            title="No engagement yet"
            description="Metrics populate once members are added and the campaign is sent."
          />
        ) : (
          <div className="space-y-3">
            {funnel.map((f) => (
              <div key={f.status} className="flex items-center gap-3">
                <div className="w-32 shrink-0">
                  <CRMStatusBadge tone={memberStatusTone(f.status)}>{f.status}</CRMStatusBadge>
                </div>
                <div className="h-6 flex-1 overflow-hidden rounded-lg bg-surface-container-high">
                  <div
                    className="h-full rounded-lg bg-[#4f46e5]"
                    style={{ width: `${(f.count / max) * 100}%` }}
                  />
                </div>
                <span className="w-12 shrink-0 text-right text-sm font-bold text-on-surface">
                  {f.count}
                </span>
              </div>
            ))}
          </div>
        )}
      </CRMCard>
    </div>
  );
}
