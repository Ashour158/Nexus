'use client';
import { ModuleGate } from '@/components/layout/module-gate';
import { accessDenied } from '@/lib/access-denied';
import { PermissionDenied } from '@/components/ui/permission-denied';


import { useMarketingCopy } from '@/components/campaigns/use-marketing-copy';

import { useAuthStore } from '@/stores/auth.store';
import { CreateTicketModal } from '@/components/tickets/create-ticket-modal';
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
  return <ModuleGate path="/campaigns"><CampaignDetailPageContent /></ModuleGate>;
}

function CampaignDetailPageContent() {
  const { tr } = useMarketingCopy();
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params?.id ?? '';
  const [tab, setTab] = useState<Tab>('overview');

  const { data: campaign, isLoading, isError, error, refetch } = useCampaign(id);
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

  if (accessDenied(error)) return <PermissionDenied />;
  if (isError || !campaign) {
    return (
      <CRMModuleShell>
        <CRMErrorState
          title={tr('Campaign not found')}
          description={tr('This campaign may have been deleted or you may not have access.')}
          action={
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void refetch()}
                className="inline-flex h-10 items-center rounded-lg border border-error/30 bg-surface px-4 text-sm font-bold text-error hover:bg-error-container"
              >
                {tr('Retry')}
              </button>
              <Link
                href="/campaigns"
                className="inline-flex h-10 items-center rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low"
              >
                {tr('Back to campaigns')}
              </Link>
            </div>
          }
        />
      </CRMModuleShell>
    );
  }

  const nextStates = STATUS_TRANSITIONS[campaign.status] ?? [];
  const missing = [
    campaign.type !== 'EMAIL' && tr('email channel'),
    !campaign.subject?.trim() && tr('subject'),
    !campaign.contentHtml?.trim() && tr('message body'),
    !campaign.memberCount && tr('audience'),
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
        eyebrow={tr('Campaign')}
        icon={Megaphone}
        title={campaign.name}
        description={campaign.subject ?? tr('No subject set.')}
        badges={
          <div className="flex flex-wrap items-center gap-2">
            <CRMStatusBadge tone={typeTone(campaign.type)}>{tr(campaign.type)}</CRMStatusBadge>
            <CRMStatusBadge tone={statusTone(campaign.status)}>{tr(campaign.status)}</CRMStatusBadge>
            <span className="rounded-lg bg-surface-container-high px-3 py-1 text-xs font-semibold text-on-surface-variant">
              {campaign.memberCount ?? 0} {tr('members')}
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
              {tr('Back')}
            </Link>
            {campaign.status === 'DRAFT' && hasPermission('campaigns:update') && !editing &&
              <button type="button" className="rounded-lg border px-3 py-2 font-semibold" onClick={()=>setEditing(true)}>{tr('Edit draft')}</button>}
            {nextStates.filter(to=>to!=='RUNNING' && hasPermission('campaigns:update')).map((to) => (
              <button
                key={to}
                type="button"
                disabled={changeStatus.isPending || editing || (to==='SCHEDULED' && (!ready || !campaign.scheduledAt || Date.parse(campaign.scheduledAt)<=Date.now()))}
                onClick={() => changeStatus.mutate({ id, status: to as CampaignStatus })}
                className="inline-flex h-10 items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface hover:bg-surface-container-low disabled:opacity-50"
              >
                {tr(to)}
              </button>
            ))}
            {canSend && hasPermission('campaigns:send') ? (
              <button
                type="button"
                disabled={!ready || send.isPending}
                onClick={async () => {
                  if(await confirm({title:tr('Send campaign?'), description:tr('Queue this email for eligible members of the saved audience now?'), cancelLabel:tr('Cancel'), confirmLabel:tr('Send')})) send.mutate(id);
                }}
                className="inline-flex h-10 items-center gap-2 rounded-lg bg-[#4f46e5] px-4 text-sm font-bold text-white hover:bg-[#4f46e5] disabled:opacity-50"
              >
                <Send className="h-4 w-4" />
                {tr(send.isPending ? 'Sending…' : 'Send')}
              </button>
            ) : null}
            <button
              type="button"
              hidden={!hasPermission('campaigns:delete')}
              disabled={remove.isPending || editing}
              onClick={async () => {
                const ok = await confirm({
                  title: tr('Delete campaign'),
                  description: tr('Delete this campaign? It can be restored via the API.'),
                  cancelLabel:tr('Cancel'), confirmLabel: tr('Delete'),
                  danger: true,
                });
                if (ok) remove.mutate(id, { onSuccess: () => router.push('/campaigns') });
              }}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-error/30 bg-surface px-4 text-sm font-bold text-error hover:bg-error-container disabled:opacity-50"
            >
              <Trash2 className="h-4 w-4" />
              {tr('Delete')}
            </button>
          </div>
        }
      />

      {editing && <CampaignEditor campaign={campaign} close={()=>setEditing(false)} />}
      {canSend && <p className="text-sm" role="status">{missing.length ? tr('Before sending, add') + ' ' + missing.join(', ') + '.' : tr('Delivery eligibility is checked again when sending.')} {tr('Scheduling requires a future date.')}</p>}
      <CRMSegmentedControl<Tab>
        value={tab}
        onChange={setTab}
        options={[
          { value: 'overview', label: tr('Overview'), icon: FileText },
          { value: 'members', label: tr('Members'), icon: Users },
          { value: 'metrics', label: tr('Metrics'), icon: BarChart3 },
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
  const { tr } = useMarketingCopy();
  const update=useUpdateCampaign();
  const [name,setName]=useState(campaign.name);
  const [subject,setSubject]=useState(campaign.subject??'');
  const [html,setHtml]=useState(campaign.contentHtml??'');
  const [sender,setSender]=useState(campaign.fromEmail??'');
  const initial=campaign.scheduledAt?new Date(campaign.scheduledAt):null;
  const [schedule,setSchedule]=useState(initial?new Date(initial.getTime()-initial.getTimezoneOffset()*60000).toISOString().slice(0,16):'');
  const style="mt-1 block w-full rounded border bg-surface p-2";
  return <CRMCard title={tr('Edit draft')}>
    <form className="grid gap-4 text-sm" onSubmit={e=>{
      e.preventDefault();
      update.mutate({id:campaign.id,data:{name:name.trim(),subject:subject.trim(),contentHtml:html,fromEmail:sender.trim()||undefined,scheduledAt:schedule?new Date(schedule).toISOString():undefined}},{onSuccess:close});
    }}>
      <label>{tr('Campaign name')}<input required className={style} value={name} onChange={e=>setName(e.target.value)}/></label>
      <label>{tr('Subject')}<input className={style} value={subject} onChange={e=>setSubject(e.target.value)}/></label>
      <label>{tr('Sender email')}<input type="email" required={!!campaign.fromEmail} className={style} value={sender} onChange={e=>setSender(e.target.value)}/></label>
      <label>{tr('Local schedule')}<input type="datetime-local" required={!!campaign.scheduledAt} className={style} value={schedule} onChange={e=>setSchedule(e.target.value)}/></label>
      <label>{tr('Message body')}<textarea className={style} rows={6} value={html} onChange={e=>setHtml(e.target.value)}/></label>
      <h3 className="font-semibold">{tr('Draft preview')}</h3>
      <iframe title={tr('Draft preview')} sandbox="" className="w-full rounded border" srcDoc={'<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;">'+sanitizeHtml(html)}/>
      <div className="flex gap-4"><button className="rounded bg-primary px-3 py-2 text-white" disabled={update.isPending||!name.trim()}>{tr('Save draft')}</button>
        <button type="button" onClick={close}>{tr('Cancel')}</button></div>
    </form>
  </CRMCard>
}

function OverviewTab({
  campaign,
}: {
  campaign: NonNullable<ReturnType<typeof useCampaign>['data']>;
}) {
  const { tr, locale } = useMarketingCopy();
  const users = useUsers({limit:100});
  const owner = users.data?.data?.find(user=>user.id===campaign.ownerId);
  const rows: Array<{ label: string; value: string }> = [
    { label: tr('Type'), value: tr(campaign.type) },
    { label: tr('Status'), value: tr(campaign.status) },
    { label: tr('Subject'), value: campaign.subject || '—' },
    { label: tr('From name'), value: campaign.fromName || '—' },
    { label: tr('From email'), value: campaign.fromEmail || '—' },
    {
      label: tr('Scheduled at'),
      value: campaign.scheduledAt ? new Date(campaign.scheduledAt).toLocaleString(locale) : '—',
    },
    {
      label: tr('Started at'),
      value: campaign.startedAt ? new Date(campaign.startedAt).toLocaleString(locale) : '—',
    },
    {
      label: tr('Completed at'),
      value: campaign.completedAt ? new Date(campaign.completedAt).toLocaleString(locale) : '—',
    },
    { label: tr('Owner'), value: owner ? [owner.firstName,owner.lastName].join(' ') : tr('Owner unavailable') },
    { label: tr('Created'), value: new Date(campaign.createdAt).toLocaleString(locale) },
  ];

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
      <CRMCard title={tr('Content preview')}>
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
            title={tr('No content yet')}
            description={tr('This campaign has no HTML content configured.')}
          />
        )}
      </CRMCard>

      <CRMCard title={tr('Details')}>
        <dl className="divide-y divide-outline-variant">
          {rows.map((r) => (
            <div key={tr(r.label)} className="flex items-start justify-between gap-4 py-2.5">
              <dt className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                {tr(r.label)}
              </dt>
              <dd className="max-w-[60%] break-words text-end text-sm text-on-surface">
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
  const { tr } = useMarketingCopy();
  const { data: members, isLoading, isError, error, refetch } = useCampaignMembers(campaignId);
  const removeMember = useRemoveCampaignMember();
  const rows = members ?? [];
  const canManageAudience = useAuthStore(s => s.hasPermission('campaigns:update'));
  const canCreateTicket = useAuthStore(s => s.hasPermission('tickets:create') || s.hasPermission('campaigns:update'));
  const [handoff, setHandoff] = useState<{ memberId: string; campaignId: string; contactId: string; email: string }>();

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      {handoff && canCreateTicket && <CreateTicketModal open handoff={handoff} onClose={() => setHandoff(undefined)} />}
      <CRMCard title={tr('Members')} description={`${rows.length} ${tr('loaded')}`} padded={false}>
        {accessDenied(error) ? <PermissionDenied /> : isError ? (
          <div className="p-5">
            <CRMErrorState
              title={tr('Unable to load members')}
              action={
                <button
                  type="button"
                  onClick={() => void refetch()}
                  className="inline-flex h-10 items-center rounded-lg border border-error/30 bg-surface px-4 text-sm font-bold text-error hover:bg-error-container"
                >
                  {tr('Retry')}
                </button>
              }
            />
          </div>
        ) : (
          <CRMTableShell className="rounded-none border-0 shadow-none">
            <table className="w-full min-w-[640px] text-start text-sm">
              <thead className="bg-surface-container-low text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                <tr>
                  <th className="px-5 py-3">{tr('Email')}</th>
                  <th className="px-5 py-3">{tr('Entity')}</th>
                  <th className="px-5 py-3">{tr('Status')}</th>
                  <th className="px-5 py-3 text-end">{tr('Actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {rows.map((m) => (
                  <tr key={m.id} className="hover:bg-surface-container-low">
                    <td className="px-5 py-3 font-medium text-on-surface">{m.email}</td>
                    <td className="px-5 py-3">
                      <CRMStatusBadge tone={m.entityType === 'LEAD' ? 'amber' : 'blue'}>
                        {tr(m.entityType)}
                      </CRMStatusBadge>
                    </td>
                    <td className="px-5 py-3">
                      <CRMStatusBadge tone={memberStatusTone(m.status as MemberStatus)}>
                        {tr(m.status)}
                      </CRMStatusBadge>
                    </td>
                    <td className="px-5 py-3 text-end">
                      {canCreateTicket && m.entityType === 'CONTACT' && <button type="button" className="me-3 text-sm text-primary underline"
                        onClick={() => setHandoff({memberId:m.id, campaignId, contactId: m.entityId, email: m.email})}>Create ticket</button>}
                      {canManageAudience && <button
                        type="button"
                        disabled={frozen || removeMember.isPending || m.status !== 'PENDING'}
                        onClick={() =>
                          removeMember.mutate({ id: campaignId, memberId: m.id })
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-error/30 bg-surface px-3 py-1.5 text-xs font-bold text-error hover:bg-error-container disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {tr('Remove')}
                      </button>}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={4}>
                      <CRMEmptyState
                        icon={Users}
                        title={tr(isLoading ? 'Loading members…' : 'No members yet')}
                        description={tr('Add contacts or leads, or bulk-import a list of emails.')}
                      />
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </CRMTableShell>
        )}
      </CRMCard>

      {frozen ? <CRMCard title={tr('Audience locked')}>{tr('Membership is frozen after launch. Opt-outs still apply.')}</CRMCard> :
        canManageAudience && members && !isError ? <AudienceBuilder campaignId={campaignId} existing={members} /> : null}
    </div>
  );
}

// ─── Metrics ──────────────────────────────────────────────────────────────

function MetricsTab({ campaignId }: { campaignId: string }) {
  const { tr } = useMarketingCopy();
  const { data: metrics, isLoading, isError, error, refetch } = useCampaignMetrics(campaignId);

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

  if (accessDenied(error)) return <PermissionDenied />;
  if (isError || !metrics) {
    return (
      <CRMErrorState
        title={tr('Unable to load metrics')}
        action={
          <button
            type="button"
            onClick={() => void refetch()}
            className="inline-flex h-10 items-center rounded-lg border border-error/30 bg-surface px-4 text-sm font-bold text-error hover:bg-error-container"
          >
            {tr('Retry')}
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
          <strong>{metrics.attribution.sourced} {tr('wins from the last eligible click')}</strong> · {metrics.attribution.influenced} {tr('other wins influenced')}
          <div>{Object.entries(metrics.attribution.revenue).map(([currency, total]) => currency + ' ' + total).join(' · ')}</div>
          {metrics.attribution.unpriced > 0 && <div>{metrics.attribution.unpriced} {tr('wins lack confirmed amounts')}</div>}
        </div>}
        {metrics.audience && <p className="col-span-full text-sm">
          {metrics.audience.added} {tr('added')} · {metrics.audience.removed} {tr('removed')} · {metrics.total} {tr('current members')}
          {metrics.audience.frozen && <> · {tr('Audience frozen')} · {metrics.audience.excluded} {tr('excluded at launch')}</>}
        </p>}
        {metrics.delivery && <p className="col-span-full text-sm text-on-surface-variant" role="status">
          {metrics.delivery.requested} {tr('requested')} · {metrics.delivery.accepted} {tr('accepted')} · {metrics.delivery.suppressed} {tr('suppressed')} · {metrics.delivery.failed} {tr('failed')} · {metrics.delivery.bounced} {tr('bounced')}
        </p>}
        <CRMMetricCard icon={Users} label={tr('Total')} value={metrics.total} tone="slate" />
        <CRMMetricCard
          icon={Send}
          label={tr('Accepted by mail service')}
          value={formatPct(metrics.rates.deliveryRate)}
          tone="blue"
        />
        <CRMMetricCard
          icon={BarChart3}
          label={tr('Open rate')}
          value={formatPct(metrics.rates.openRate)}
          tone="emerald"
        />
        <CRMMetricCard
          icon={BarChart3}
          label={tr('Click rate')}
          value={formatPct(metrics.rates.clickRate)}
          tone="blue"
        />
        <CRMMetricCard
          icon={BarChart3}
          label={tr('Conversion rate')}
          value={formatPct(metrics.rates.conversionRate)}
          tone="emerald"
        />
        <CRMMetricCard
          icon={BarChart3}
          label={tr('Bounce rate')}
          value={formatPct(metrics.rates.bounceRate)}
          tone="rose"
        />
        <CRMMetricCard
          icon={BarChart3}
          label={tr('Unsubscribe rate')}
          value={formatPct(metrics.rates.unsubscribeRate)}
          tone="amber"
        />
      </CRMMetricGrid>

      <CRMCard title={tr('Funnel by member status')}>
        {metrics.total === 0 ? (
          <CRMEmptyState
            icon={BarChart3}
            title={tr('No engagement yet')}
            description={tr('Metrics populate once members are added and the campaign is sent.')}
          />
        ) : (
          <div className="space-y-3">
            {funnel.map((f) => (
              <div key={tr(f.status)} className="flex items-center gap-3">
                <div className="w-32 shrink-0">
                  <CRMStatusBadge tone={memberStatusTone(f.status)}>{tr(f.status)}</CRMStatusBadge>
                </div>
                <div className="h-6 flex-1 overflow-hidden rounded-lg bg-surface-container-high">
                  <div
                    className="h-full rounded-lg bg-[#4f46e5]"
                    style={{ width: `${(f.count / max) * 100}%` }}
                  />
                </div>
                <span className="w-12 shrink-0 text-end text-sm font-bold text-on-surface">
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
