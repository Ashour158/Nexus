'use client';

import { MentionPicker, mentionedIds, type Mention } from '@/components/mention-picker';
import { ServiceEstimatePanel } from '@/components/tickets/service-estimate';
import { ServiceLedger } from '@/components/tickets/service-ledger';
import { RecordTab } from '@/components/layout/record-tabs';
import { useQuery } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { AccountChoice, ContactChoice } from '@/components/tickets/create-ticket-modal';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useContext, useEffect, useState, useRef } from 'react';
import { useContact } from '@/hooks/use-contacts';
import { useCampaign } from '@/hooks/use-campaigns';
import { useAccount } from '@/hooks/use-accounts';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, Lock, MessageSquare, History as HistoryIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { Avatar } from '@/components/ui/avatar';
import { TicketStatusPill, TicketPriorityPill, SlaBreachBadge } from '@/components/tickets/ticket-pills';
import { useAuthStore } from '@/stores/auth.store';
import { AssigneePicker, memberLabel } from '@/components/tickets/assignee-picker';
import { useUsers } from '@/hooks/use-users';
import { useWorkspaceDate } from '@/hooks/use-workspace-date';
import { cn } from '@/lib/cn';
import {
  type Ticket,
  useUpdateTicket,
  useTicket,
  useTicketComments,
  useTicketHistory,
  useTransitionTicket,
  useAssignTicket,
  useAddTicketComment,
  allowedNextStatuses,
  type TicketStatus,
  type TicketEvent,
  type TicketComment,
} from '@/hooks/use-tickets';

type Tab = 'comments' | 'history';

const fieldStyle = { borderColor: 'var(--border-color)', color: 'var(--text-primary)' } as const;

function TicketCorrection({ticket}: {ticket: Ticket}) {
  const [open,setOpen] = useState(false);
  const [search,setSearch] = useState('');
  const [accountId,setAccountId] = useState('');
  const [contactId,setContactId] = useState('');
  const update = useUpdateTicket();
  if (!open) return <Button type="button" variant="outline" onClick={()=>{
    setSearch('');
    setAccountId(ticket.accountId ?? '');
    setContactId(ticket.requesterContactId ?? '');
    setOpen(true);
  }}>Edit ticket</Button>;
  return <form className="space-y-2 text-sm [&_input]:w-full [&_textarea]:w-full" onSubmit={e=>{
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    const value = (key:string) => String(values.get(key) ?? '').trim();
    update.mutate({id:ticket.id, data:{
      subject:value('subject'), description:value('description') || null, requesterEmail:value('email') || null,
      ...(accountId !== (ticket.accountId ?? '') && {accountId:accountId || null}),
      ...(contactId !== (ticket.requesterContactId ?? '') && {requesterContactId:contactId || null}),
    }},{onSuccess:()=>setOpen(false)});
  }}>
    <label>Subject<input required name="subject" defaultValue={ticket.subject}/></label>
    <label>Description<textarea name="description" defaultValue={ticket.description ?? ''}/></label>
    <label>Requester email<input type="email" name="email" defaultValue={ticket.requesterEmail ?? ''}/></label>
    <label htmlFor="ticket-account">Account</label>
    <AccountChoice {...{search,setSearch,accountId}} setAccountId={id => {
      if (id !== accountId) setContactId('');
      setAccountId(id);
    }}/>
    <ContactChoice key={accountId} {...{accountId,contactId,setContactId}}/>
    <Button type="submit" disabled={update.isPending}>Save changes</Button>
    <Button type="button" variant="outline" onClick={()=>setOpen(false)}>Cancel</Button>
  </form>;
}

function RelatedArticles({ticketId}: {ticketId: string}) {
  const canRead = useAuthStore(s => s.hasPermission('knowledge:read'));
  const articles = useQuery({
    queryKey: ['tickets',ticketId,'articles'], enabled:canRead,
    queryFn: () => apiClients.tickets.get<Array<{articleId:string; title?:string; status?:string}>>('/tickets/'+ticketId+'/articles'),
  });
  if (!canRead || (!articles.isError && !articles.data?.length)) return null;
  return <InfoCard title="Related articles">
    {articles.isError && <p>Related articles unavailable</p>}
    {articles.data?.map(item=><Link className="block text-primary underline" key={item.articleId} href={'/knowledge/'+encodeURIComponent(item.articleId)}>
      {item.title ?? 'Article unavailable'} {item.status}
    </Link>)}
  </InfoCard>;
}

function TicketLinks({contactId, campaignId}: {contactId?: string | null; campaignId?: unknown}) {
  const canReadContact = useAuthStore(s => s.hasPermission('contacts:read'));
  const canReadCampaign = useAuthStore(s => s.hasPermission('campaigns:read'));
  const safeId = (id: unknown) => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id) ? id : '';
  const contact = useContact(canReadContact ? safeId(contactId) : '');
  const campaign = useCampaign(canReadCampaign ? safeId(campaignId) : '');
  return <>
    <div className="text-sm">Requester contact · {canReadContact && contact.data
      ? <Link className="text-primary underline" href={`/contacts/${contact.data.id}`}>{contact.data.firstName} {contact.data.lastName}</Link>
      : contactId ? 'Private contact. Ask the owner or administrator to share this record.' : '—'}</div>
    {safeId(campaignId) && <div className="text-sm">Source · {canReadCampaign && campaign.data
      ? <Link className="text-primary underline" href={`/campaigns/${campaign.data.id}`}>{campaign.data.name}</Link>
      : 'Campaign'}</div>}
  </>;
}

function FinanceStatement() {
  const params = useParams();
  const ar = useContext(NavigationLocale) === 'ar';
  const users = useUsers();
  return <main className="p-6">
    <h1 className="text-xl font-semibold">{ar ? 'مساهمة الخدمة' : 'Service contribution'}</h1>
    <p>{ar ? 'عرض مالي للقراءة فقط دون سجل التذكرة.' : 'Read-only financial statement. Ticket history is restricted.'}</p>
    <ServiceLedger ticketId={params.id as string} userName={id => {
      const person = users.data?.data.find(u => u.id === id);
      return person ? memberLabel(person) : ar ? 'عضو في الفريق' : 'Team member';
    }} />
  </main>;
}

export default function TicketDetailPage() {
  const canRead = useAuthStore((s) => s.hasPermission('tickets:read'));
  const canReconcile = useAuthStore(s => s.hasPermission('invoices:read') && s.hasPermission('billing:read'));
  if (!canRead && canReconcile) return <FinanceStatement />;
  if (!canRead) {
    return <div className="p-6"><EmptyState icon="Lock" title="Ticket access required"
      description="You do not have permission to view tickets." /></div>;
  }

  return <TicketDetailPageContent />;
}

function TicketDetailPageContent() {
  const { display: formatDateTime } = useWorkspaceDate();
  const params = useParams();
  const ticketId = params.id as string;
  const [tab, setTab] = useState<Tab>('comments');

  const canUpdate = useAuthStore((s) => s.hasPermission('tickets:update'));
  const canAssign = useAuthStore((s) => s.hasPermission('tickets:assign'));
  const ticketQuery = useTicket(ticketId);
  const survey = useQuery({
    queryKey: ['ticket-satisfaction',ticketId,ticketQuery.data?.updatedAt],
    enabled: Boolean(ticketQuery.data?.resolvedAt || ticketQuery.data?.reopenCount),
    retry: false,
    queryFn: () => apiClients.tickets.get<{status:string;score:number|null;respondedAt:string|null} | null>(
      '/csat/tickets/' + encodeURIComponent(ticketId) + '?optional=true'),
  });
  const canReadAccount = useAuthStore(s => s.hasPermission('accounts:read'));
  const account = useAccount(canReadAccount ? ticketQuery.data?.accountId ?? '' : '');
  const usersQuery = useUsers({ limit: 100 });
  const users = usersQuery.data?.data ?? [];
  const userName = (id?: string | null) => {
    if (!id) return '—';
    const u = users.find((x) => x.id === id);
    return u ? memberLabel(u) : 'Team member';
  };

  const transition = useTransitionTicket();
  const [finish, setFinish] = useState<TicketStatus | null>(null);
  const [finishRevision, setFinishRevision] = useState('');
  const [disposition, setDisposition] = useState('ANSWERED');
  const [resolution, setResolution] = useState('');
  const finishing = useRef(false);
  const assign = useAssignTicket();

  const ticket = ticketQuery.data;
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    if (!ticket || ticket.slaPausedAt || ticket.resolvedAt) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticket]);

  const overdue = !!ticket && !ticket.resolvedAt && !ticket.slaPausedAt &&
    ((!ticket.firstRespondedAt && !!ticket.firstResponseDueAt && Date.parse(ticket.firstResponseDueAt) < clock) ||
     (!!ticket.resolutionDueAt && Date.parse(ticket.resolutionDueAt) < clock));

  if (ticketQuery.isLoading) {
    return (
      <div className="min-h-screen px-4 py-6 sm:px-6 lg:px-8" style={{ backgroundColor: 'var(--bg-secondary)' }}>
        <Skeleton className="mb-4 h-8 w-64" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (ticketQuery.isError || !ticket) {
    return (
      <div className="min-h-screen px-4 py-6 sm:px-6 lg:px-8" style={{ backgroundColor: 'var(--bg-secondary)' }}>
        <EmptyState
          icon="Ticket"
          title="Ticket not found"
          description="This ticket may have been deleted or you may not have access."
          cta={{ label: 'Back to tickets', href: '/tickets' }}
        />
      </div>
    );
  }

  const nextStatuses = allowedNextStatuses(ticket.status);

  return (
    <div className="min-h-screen px-4 py-6 sm:px-6 lg:px-8" style={{ backgroundColor: 'var(--bg-secondary)' }}>
      <Link
        href="/tickets"
        className="mb-4 inline-flex items-center gap-1.5 text-sm hover:underline"
        style={{ color: 'var(--text-muted)' }}
      >
        <ArrowLeft className="h-4 w-4" /> Tickets
      </Link>

      {/* Header */}
      <div
        className="mb-6 rounded-xl border p-5"
        style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border-color)' }}
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
              <span className="font-mono">{ticket.number}</span>
              <span>·</span>
              <span>{ticket.channel}</span>
              {ticket.reopenCount > 0 ? (
                <>
                  <span>·</span>
                  <span>Reopened {ticket.reopenCount}×</span>
                </>
              ) : null}
            </div>
            <RecordTab title={ticket.subject} />
            <h1 className="mt-1 text-xl font-semibold" style={{ color: 'var(--text-primary)' }}>
              {ticket.subject}
            </h1>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <TicketStatusPill status={ticket.status} />
              <TicketPriorityPill priority={ticket.priority} />
              <SlaBreachBadge breached={ticket.slaBreached || overdue} />
            </div>
          </div>

          <div className="flex flex-col items-stretch gap-2">
            {canUpdate && <div className="flex items-center gap-2">
              <label className="text-xs font-medium" style={{ color: 'var(--text-muted)' }} htmlFor="status-select">
                Change status
              </label>
              <select
                id="status-select"
                className="h-9 rounded-lg border bg-transparent px-2.5 text-sm outline-none focus:border-primary disabled:opacity-50"
                style={fieldStyle}
                value=""
                disabled={transition.isPending || nextStatuses.length === 0}
                onChange={(e) => {
                  const to = e.target.value as TicketStatus;
                  if (to === 'RESOLVED' || (to === 'CLOSED' && !ticket.resolvedAt)) {
                    setFinishRevision(ticket.updatedAt);
                    setFinish(to);
                    return;
                  }
                  setFinish(null);
                  if (to) transition.mutate({ id: ticket.id, status: to, expectedUpdatedAt: ticket.updatedAt });
                }}
              >
                <option value="">{nextStatuses.length ? 'Select…' : 'No moves'}</option>
                {nextStatuses.map((s) => (
                  <option key={s} value={s}>
                    {s.replace('_', ' ')}
                    {s === 'OPEN' && (ticket.status === 'RESOLVED' || ticket.status === 'CLOSED') ? ' (reopen)' : ''}
                  </option>
                ))}
              </select>
            </div>}
            {canUpdate && finish && <div className="grid w-full gap-2 rounded-lg border p-3 text-sm">
              <label>Outcome
                <select className="ml-2 rounded border p-2" value={disposition} onChange={e => setDisposition(e.target.value)}>
                  <option value="ANSWERED">Answered</option>
                  <option value="DUPLICATE">Duplicate</option>
                  <option value="INVALID">Invalid request</option>
                  <option value="SELF_SERVICE">Self-service</option>
                </select>
              </label>
              <label>Resolution note
                <textarea className="w-full rounded border p-2" maxLength={1000} value={resolution} onChange={e=>setResolution(e.target.value)} placeholder="Describe the outcome in at least five characters" />
              </label>
              {!ticket.assigneeId && <p>Assign a resolver first.</p>}
              {finishRevision !== ticket.updatedAt && (
                <p role="alert">This ticket changed while you were writing. Review the latest details and select the status again. Your note will be kept.</p>
              )}
              {disposition === 'ANSWERED' ? !ticket.firstRespondedAt && <p>Save a public reply before marking this answered.</p> : <p>Exception recorded in history. No new satisfaction survey will be requested.</p>}
              <div className="flex gap-4">
                <button type="button" className="rounded bg-primary px-3 py-2 text-white disabled:opacity-50"
                  disabled={finishRevision !== ticket.updatedAt || !ticket.assigneeId || (disposition === 'ANSWERED' && !ticket.firstRespondedAt) || resolution.trim().length < 5 || transition.isPending}
                  onClick={()=>{
                    if (finishing.current) return;
                    finishing.current = true;
                    transition.mutate({id: ticket.id, status: finish, expectedUpdatedAt: finishRevision, disposition, resolution: resolution.trim()}, {
                      onSuccess:()=>{setFinish(null);setDisposition('ANSWERED');setResolution('');},
                      onSettled:()=>{ finishing.current = false; },
                    });
                  }}>
                  {finish === 'CLOSED' ? 'Close ticket' : 'Resolve ticket'}
                </button>
                <button type="button" onClick={()=>setFinish(null)}>Cancel</button>
              </div>
            </div>}
            {canAssign && <div className="flex items-center gap-2">
              <label className="text-xs font-medium" style={{ color: 'var(--text-muted)' }} htmlFor="assignee-select">
                Assignee
              </label>
              <AssigneePicker id="assignee-select" value={ticket.assigneeId ?? ''}
                current={users.find(user => user.id === ticket.assigneeId)} disabled={assign.isPending}
                onChange={assigneeId => {
                  if (assigneeId !== (ticket.assigneeId ?? '')) assign.mutate({ id: ticket.id, expectedUpdatedAt: ticket.updatedAt, assigneeId }, {onError:()=>void ticketQuery.refetch()});
                }} />
            </div>}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        {/* Main column: description + tabs */}
        <div className="lg:col-span-2">
          {ticket.description ? (
            <div
              className="mb-6 rounded-xl border p-5"
              style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border-color)' }}
            >
              <h2 className="mb-2 text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                Description
              </h2>
              <p className="whitespace-pre-wrap text-sm" style={{ color: 'var(--text-secondary)' }}>
                {ticket.description}
              </p>
            </div>
          ) : null}

          <div
            className="rounded-xl border"
            style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border-color)' }}
          >
            <div className="flex gap-1 border-b px-2" style={{ borderColor: 'var(--border-color)' }}>
              <TabButton active={tab === 'comments'} onClick={() => setTab('comments')}>
                <MessageSquare className="h-4 w-4" /> Comments
              </TabButton>
              <TabButton active={tab === 'history'} onClick={() => setTab('history')}>
                <HistoryIcon className="h-4 w-4" /> History
              </TabButton>
            </div>
            <div className="p-5">
              {/* Keep drafts in memory across History, and clear them when the ticket or access changes. */}
              <div hidden={tab !== 'comments'}>
                <CommentsTab key={ticket.id + ':' + canUpdate} ticketId={ticket.id} userName={userName}
                  canUpdate={canUpdate} hasAccount={Boolean(ticket.accountId)} />
              </div>
              {tab === 'history' && (ticket.resolvedAt || ticket.reopenCount > 0) && (
                <p role="status" className="mb-3 text-sm">Customer satisfaction · {survey.isError
                  ? 'Could not retrieve survey status' : survey.isLoading ? 'Checking…'
                  : !survey.data ? 'No survey requested'
                  : survey.data.status === 'RESPONDED' ? 'Responded · ' + survey.data.score + ' / 5'
                  : survey.data.status === 'PENDING' ? 'Requested · delivery unconfirmed'
                  : survey.data.status === 'EXPIRED' ? 'Expired' : survey.data.status}</p>
              )}
              {tab === 'history' && <HistoryTab ticketId={ticket.id} userName={userName} />}
            </div>
          </div>
          {ticket.accountId && <ServiceEstimatePanel ticketId={ticket.id} />}
          <ServiceLedger ticketId={ticket.id} userName={userName} />
        </div>

        {/* Sidebar: requester / account / SLA */}
        <aside className="space-y-4">
          {ticket.reopenCount > 0 && !ticket.queueId && !ticket.assigneeId && <p role="status">Reopened without a queue. Assign an available resolver.</p>}
          <RelatedArticles ticketId={ticket.id} />
          <InfoCard title="Requester & account">
            {canUpdate && <TicketCorrection key={ticket.id} ticket={ticket} />}
            <InfoRow label="Requester email" value={ticket.requesterEmail ?? '—'} />
            <TicketLinks contactId={ticket.requesterContactId} campaignId={ticket.customFields?.campaignId} />
            <div className="text-sm">Account · {ticket.accountId && canReadAccount && account.data
              ? <Link className="text-primary underline" href={`/accounts/${account.data.id}`}>{account.data.name}</Link>
              : ticket.accountId ? 'Account unavailable. Ask the owner or administrator to share this record.' : '—'}</div>
          </InfoCard>

          <InfoCard title="Assignment">
            <InfoRow
              label="Assignee"
              value={
                ticket.assigneeId ? (
                  <span className="inline-flex items-center gap-2">
                    <Avatar name={userName(ticket.assigneeId)} size="sm" />
                    {userName(ticket.assigneeId)}
                  </span>
                ) : (
                  'Unassigned'
                )
              }
            />
            <InfoRow label="Team" value={ticket.teamId ?? '—'} mono />
          </InfoCard>

          <InfoCard title="SLA">
            <InfoRow label="First response due" value={formatDateTime(ticket.firstResponseDueAt)} />
            <InfoRow label="First responded" value={formatDateTime(ticket.firstRespondedAt)} />
            <InfoRow label="Resolution due" value={formatDateTime(ticket.resolutionDueAt)} />
            <InfoRow label="Resolved" value={formatDateTime(ticket.resolvedAt)} />
            <InfoRow
              label="Status"
              value={!ticket.firstResponseDueAt && !ticket.resolutionDueAt ? 'No policy applied'
                : ticket.slaBreached ? <SlaBreachBadge breached />
                : ticket.resolvedAt ? 'Completed' : ticket.slaPausedAt ? 'Paused'
                : overdue ? 'Overdue' : <span className="text-success">On track</span>}
            />
          </InfoCard>

          <InfoCard title="Details">
            <InfoRow label="Type" value={ticket.type ?? '—'} />
            <InfoRow label="Channel" value={ticket.channel} />
            <InfoRow label="Created" value={formatDateTime(ticket.createdAt)} />
            <InfoRow label="Updated" value={formatDateTime(ticket.updatedAt)} />
            {ticket.tags.length > 0 ? (
              <InfoRow
                label="Tags"
                value={
                  <span className="flex flex-wrap gap-1">
                    {ticket.tags.map((t) => (
                      <span
                        key={t}
                        className="rounded-full bg-surface-container-high px-2 py-0.5 text-xs dark:bg-surface-container-high"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {t}
                      </span>
                    ))}
                  </span>
                }
              />
            ) : null}
          </InfoCard>
        </aside>
      </div>
    </div>
  );
}

// ─── Comments tab ──────────────────────────────────────────────────────────────

function replyState(comment: TicketComment) {
  if (comment.isInternal) return 'Internal note saved';
  switch (comment.deliveryStatus) {
    case 'queued': return 'Public reply saved · Delivery queued';
    case 'delivered': return 'Public reply delivered';
    case 'failed': return 'Public reply saved · Delivery failed';
    default: return 'Public reply saved · Delivery unconfirmed';
  }
}

function CommentsTab({
  ticketId,
  userName,
  canUpdate,
  hasAccount,
}: {
  ticketId: string;
  canUpdate: boolean;
  hasAccount: boolean;
  userName: (id?: string | null) => string;
}) {
  const { display: formatDateTime } = useWorkspaceDate();
  const commentsQuery = useTicketComments(ticketId);
  const addComment = useAddTicketComment();
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [drafts, setDrafts] = useState({ note: '', reply: '' });
  const [isInternal, setIsInternal] = useState(false);
  const [receipt, setReceipt] = useState('');
  const draft = isInternal ? 'note' : 'reply';
  const body = drafts[draft];

  const comments = (commentsQuery.data ?? []).filter((c) => canUpdate || !c.isInternal);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canUpdate || !body.trim() || addComment.isPending) return;
    if (!navigator.onLine) {
      setReceipt('You are offline. Your draft has not been sent. Reconnect and try again.');
      return;
    }
    setReceipt('');
    addComment.mutate(
      { id: ticketId, body: body.trim(), isInternal, ...(isInternal && mentions.length > 0 && { mentions: mentionedIds(body, mentions) }) },
      { onSuccess: comment => {
        setDrafts(current => ({ ...current, [draft]: '' }));
        if (isInternal) setMentions([]);
        setReceipt(replyState(comment));
      } }
    );
  };

  return (
    <div className="space-y-5">
      {!canUpdate ? (
        <p className="text-sm text-on-surface-variant">Comments are read-only. Ask a support agent to post a reply.</p>
      ) : (
        <form onSubmit={submit} className="space-y-2">
          <textarea
            className={cn(
              'min-h-[80px] w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus:border-primary',
              isInternal && 'border-warning/40 '
            )}
            style={{ borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
            aria-label={isInternal ? 'Internal note text' : 'Public reply text'}
            disabled={addComment.isPending}
            placeholder={isInternal ? 'Write a note for agents…' : 'Write a public reply…'}
            value={body}
            onChange={e => { setReceipt(''); setDrafts({ ...drafts, [draft]: e.target.value }); }}
          />
          {isInternal && <MentionPicker text={body} mentions={mentions} onChange={(text, next) => {
            setDrafts({ ...drafts, note: text }); setMentions(next);
          }} />}
          <p className="text-xs text-on-surface-variant">
            {isInternal
              ? 'For agents only. Hidden from the requester.'
              : hasAccount
                ? 'Public on the ticket. Customers with account portal access can see this reply. Email delivery is unconfirmed.'
                : 'Public on the ticket. No customer account is linked. Email delivery is unconfirmed.'}
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-2 text-sm" style={{ color: 'var(--text-secondary)' }}>
              <input
                type="checkbox"
                checked={isInternal}
                disabled={addComment.isPending}
                onChange={(e) => { setReceipt(''); setIsInternal(e.target.checked); }}
                className="h-4 w-4 rounded border-outline-variant text-primary focus:ring-primary"
              />
              <Lock className="h-3.5 w-3.5" /> Internal note
            </label>
            <Button type="submit" size="sm" isLoading={addComment.isPending} disabled={!body.trim()}>
              {isInternal ? 'Save internal note' : 'Post public reply'}
            </Button>
          </div>
          {receipt && <p role="status" className="text-sm text-primary">{receipt}</p>}
        </form>
      )}

      {commentsQuery.isError ? (
        <button type="button" onClick={() => void commentsQuery.refetch()} className="text-primary underline">Reload comments</button>
      ) : commentsQuery.isLoading ? (
        <div className="space-y-3">
          {[1, 2].map((i) => (
            <Skeleton key={i} className="h-16 w-full" />
          ))}
        </div>
      ) : comments.length === 0 ? (
        <p className="py-4 text-center text-sm" style={{ color: 'var(--text-muted)' }}>
          No comments yet.
        </p>
      ) : (
        <ul className="space-y-3">
          {comments.map((c) => (
            <li
              key={c.id}
              className={cn(
                'rounded-lg border p-3',
                c.isInternal
                  ? 'border-warning/30 bg-warning-container '
                  : 'border-[var(--border-color)]'
              )}
            >
              <div className="mb-1 flex items-center justify-between text-xs" style={{ color: 'var(--text-muted)' }}>
                <span className="inline-flex items-center gap-2">
                  <Avatar name={userName(c.authorId)} size="sm" />
                  <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {userName(c.authorId)}
                  </span>
                  {c.isInternal ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-warning-container px-1.5 py-0.5 text-[10px] font-medium text-warning ">
                      <Lock className="h-3 w-3" /> Internal
                    </span>
                  ) : <span className="text-xs text-on-surface-variant">{replyState(c)}</span>}
                </span>
                <span>{formatDateTime(c.createdAt)}</span>
              </div>
              <p className="whitespace-pre-wrap text-sm" style={{ color: 'var(--text-primary)' }}>
                {c.body}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ─── History tab ─────────────────────────────────────────────────────────────

const EVENT_LABEL: Record<string, string> = {
  csat_requested: 'Satisfaction survey requested',
  created: 'Ticket created',
  updated: 'Ticket updated',
  status_changed: 'Status changed',
  assigned: 'Assignment changed',
  comment_added: 'Comment added',
  deleted: 'Ticket deleted',
  restored: 'Ticket restored',
  sla_breached: 'SLA breached',
};

function describe(e: TicketEvent, userName: (id: string) => string): string {
  const d = e.data ?? {};
  if (e.type === 'status_changed' && d.from && d.to) {
    return `${String(d.from)} → ${String(d.to)}${d.reopen ? ' (reopen)' : ''}${d.disposition ? ' · ' + String(d.disposition).replace('_', ' ') + ' · ' + String(d.resolution) : ''}`;
  }
  if (e.type === 'assigned' || e.type === 'routed') {
    const name = (id: unknown) => typeof id === 'string' && id ? userName(id) : 'Unassigned';
    return ('previousAssigneeId' in d ? name(d.previousAssigneeId) + ' → ' : '') + name(d.assigneeId);
  }
  if (e.type === 'comment_added') return d.isInternal ? 'Internal note' : 'Public reply';
  if (e.type === 'updated' && Array.isArray(d.fields)) return `Fields: ${(d.fields as string[]).join(', ')}`;
  if (e.type === 'created' && d.number) return String(d.number);
  return '';
}

function HistoryTab({
  ticketId,
  userName,
}: {
  ticketId: string;
  userName: (id?: string | null) => string;
}) {
  const { display: formatDateTime } = useWorkspaceDate();
  const historyQuery = useTicketHistory(ticketId);
  const events = historyQuery.data ?? [];

  if (historyQuery.isLoading) {
    return (
      <div className="space-y-3">
        {[1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-10 w-full" />
        ))}
      </div>
    );
  }

  if (historyQuery.isError) {
    return <button type="button" onClick={() => void historyQuery.refetch()} className="text-primary underline">Reload history</button>;
  }

  if (events.length === 0) {
    return (
      <p className="py-4 text-center text-sm" style={{ color: 'var(--text-muted)' }}>
        No history yet.
      </p>
    );
  }

  return (
    <ol className="relative space-y-4 border-s ps-5" style={{ borderColor: 'var(--border-color)' }}>
      {events.map((e) => (
        <li key={e.id} className="relative">
          <span
            className="absolute -start-[23px] top-1 h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: 'var(--primary, #6366f1)' }}
            aria-hidden="true"
          />
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
              {EVENT_LABEL[e.type] ?? e.type}
            </span>
            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {formatDateTime(e.createdAt)}
            </span>
          </div>
          {describe(e, userName) ? (
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              {describe(e, userName)}
            </p>
          ) : null}
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            {e.actorId ? `by ${userName(e.actorId)}` : 'system'}
          </p>
        </li>
      ))}
    </ol>
  );
}

// ─── Small presentational helpers ─────────────────────────────────────────────

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex items-center gap-1.5 border-b-2 px-3 py-3 text-sm font-medium transition-colors',
        active ? 'border-primary text-primary' : 'border-transparent text-on-surface-variant hover:text-on-surface'
      )}
      aria-pressed={active}
    >
      {children}
    </button>
  );
}

function InfoCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div
      className="rounded-xl border p-4"
      style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border-color)' }}
    >
      <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
        {title}
      </h3>
      <dl className="space-y-2">{children}</dl>
    </div>
  );
}

function InfoRow({
  label,
  value,
  mono,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3 text-sm">
      <dt style={{ color: 'var(--text-muted)' }}>{label}</dt>
      <dd className={cn('text-end', mono && 'font-mono text-xs')} style={{ color: 'var(--text-secondary)' }}>
        {value}
      </dd>
    </div>
  );
}
