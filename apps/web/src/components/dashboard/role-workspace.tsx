'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import Link from 'next/link';
import { useState, useEffect } from 'react';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { useCampaigns } from '@/hooks/use-campaigns';
import { useDeals, useDealScoringInsights } from '@/hooks/use-deals';
import { useInvoices } from '@/hooks/use-invoices';
import { useTickets } from '@/hooks/use-tickets';
import { useActivities, useCreateActivity } from '@/hooks/use-activities';
import { useUsers } from '@/hooks/use-users';
import { OnboardingChecklist } from '@/components/onboarding/onboarding-checklist';
import { Skeleton } from '@/components/ui/skeleton';
import { AiPredictionPanel } from '@/components/crm/AiPredictionPanel';
import { localDay } from './day-agenda';
import { assigned, launches, opportunities, order, receivables, support, workspaces, type Priority, type WorkspaceKey } from './workspace-model';

interface Result {
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
}

function Queue({ title, query, items, scope, explain }: {
  title: string; query: Result; items: Priority[]; scope: string; explain?: boolean;
}) {
  const uiLabel = useWorkspaceLabel();
  const [filter, setFilter] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState('');
  const sorted = items.filter(item => item.rank >= filter).sort(order);
  const rows = expanded ? sorted : sorted.slice(0, 8);
  const focus = rows.find(item => item.href === selected) ?? rows[0];
  return <section aria-label={uiLabel(title)} className="mt-6 border-y border-outline-variant">
    <div className="flex flex-wrap items-center gap-3 py-4">
      <h2 className="me-auto font-semibold">{uiLabel(title)}</h2>
      <select className="rounded-md border border-outline-variant bg-surface p-2 text-sm" aria-label={uiLabel("Priority")}
        value={filter} onChange={e => { setFilter(Number(e.target.value)); setExpanded(false); }}>
        <option value={0}>{uiLabel("All priorities")}</option><option value={3}>{uiLabel("Needs attention")}</option>
      </select>
      <button type="button" className="p-2" aria-label={uiLabel("Refresh work list")} disabled={query.isFetching}
        onClick={() => void query.refetch()}><RefreshCw size={16} /></button>
    </div>
    {query.isLoading ? <Skeleton className="mb-4 h-36" /> : query.isError ?
      <p role="alert" className="pb-4">{uiLabel("Unable to load this list.")} <button className="underline" onClick={() => void query.refetch()}>{uiLabel("Retry")}</button></p> :
      <>
        <p className="pb-3 text-sm text-on-surface-variant">{uiLabel(scope)} · {items.filter(r => r.rank >= 3).length} {uiLabel("need attention")}</p>
        {!rows.length && <p className="py-6">{uiLabel("No matching items in this view.")}</p>}
        {rows.map(row => <div key={row.href} className="flex items-center gap-3 border-t border-outline-variant py-3 text-sm">
          <Link href={row.href} className="grid min-w-0 flex-1 items-center gap-1 hover:underline md:grid-cols-[1fr_1.4fr_1fr] md:gap-4">
            <strong className="break-words font-semibold">{row.title}</strong>
            <span className={row.rank >= 3 ? 'font-semibold' : 'text-on-surface-variant'}>{row.rank >= 3 && '↑ '}{uiLabel(row.reason)}
              {row.detail && <small className="mt-1 block font-normal tabular-nums">{row.detail}</small>}</span>
            <span className="break-words text-primary">{uiLabel(row.action)} <ArrowUpRight className="inline" size={14} /></span>
          </Link>
          {explain && <button className="rounded-md border border-outline-variant px-2 py-1 aria-pressed:bg-primary-container aria-pressed:text-on-primary-container"
            aria-label={'Explain ' + row.title} aria-pressed={focus === row} onClick={() => setSelected(row.href)}>{uiLabel("Why?")}</button>}
        </div>)}
        {sorted.length > 8 && <button className="py-3 text-sm text-primary" onClick={() => setExpanded(v => !v)}>
          {expanded ? 'Show fewer' : 'Show all ' + sorted.length}</button>}
        {explain && focus && <Prediction key={focus.href} deal={focus} />}
      </>}
  </section>;
}

function SuggestedTask({deal}: {deal: Priority}) {
  const ownerId = useAuthStore(s => s.userId);
  const allowed = useAuthStore(s => s.hasPermission('activities:create') && s.hasPermission('activities:read'));
  const dealId = deal.href.slice('/deals/'.length);
  const prior = useActivities({type:'TASK',dealId,ownerId:ownerId ?? undefined,limit:100},
    {enabled:allowed && !!ownerId});
  const create = useCreateActivity();
  if (!allowed || !ownerId || !prior.data || prior.isError) return null;
  const source = deal.action.slice(0,200);
  const tasks = prior.data.data.filter(t=>t.customFields?.priorityAction === source && t.status !== 'CANCELLED');
  const active = tasks.find(t=>t.status !== 'COMPLETED');
  return <div className="mb-3 text-sm" aria-live="polite">
    {active || create.data ? <Link className="text-primary underline" href="/tasks">Follow-up scheduled · View tasks</Link> :
      tasks.length ? <p>Follow-up completed. <Link href={deal.href} className="underline">Update the next step or close date</Link> to reassess this priority.</p> :
      <button type="button" disabled={create.isPending} className="rounded-md border border-primary px-3 py-2 text-primary"
        onClick={() => create.mutate({ownerId,dealId,type:'TASK',subject:source,priority:deal.rank >= 3 ? 'HIGH' : 'NORMAL',
          dueDate:new Date(Date.now()+86400000).toISOString(),customFields:{priorityAction:source},attendees:[]})}>
        {create.isPending ? 'Scheduling…' : 'Create a task for tomorrow · '+source}
      </button>}
    {create.isError && <p role="alert">Could not schedule this follow-up. Check your access and try again.</p>}
  </div>;
}

function Prediction({ deal }: { deal: Priority }) {
  const uiLabel = useWorkspaceLabel();
  const query = useDealScoringInsights(deal.href.slice('/deals/'.length));
  const ai = query.data?.ai;
  return <div className="border-t border-outline-variant py-5" aria-live="polite">
    <h3 className="mb-2 font-medium">{deal.title} {uiLabel("· Deal health")}</h3>
    <SuggestedTask deal={deal} />
    {query.isLoading ? <Skeleton className="h-20" /> : query.isError ?
      <button className="text-sm underline" onClick={() => void query.refetch()}>{uiLabel("Retry prediction")}</button> :
      <>
        {query.data?.recommendations?.map((message, i) => <p className="mb-2 text-sm" key={i}>{message}</p>)}
        {ai ? <AiPredictionPanel insights={ai.insights} probability={ai.winProbability} score={ai.score} /> :
          <p className="text-sm text-on-surface-variant">{uiLabel("No prediction available. Priorities use deadlines and next steps.")}</p>}
      </>}
  </div>;
}

const limit = 100;
function Customers({ now }: { now: Date }) {
  const uiLabel = useWorkspaceLabel();
  const q = useTickets({ limit });
  return <Queue title={uiLabel("Response and resolution deadlines")} query={q} scope={uiLabel("First 100 tickets")} items={support(q.data ?? [], now.getTime())} />;
}
function Finance({ now }: { now: Date }) {
  const uiLabel = useWorkspaceLabel();
  const q = useInvoices({ limit });
  return <Queue title={uiLabel("Collections")} query={q} scope={uiLabel("First 100 invoices")} items={receivables(q.data?.data ?? [], localDay(now))} />;
}
function Marketing({ now }: { now: Date }) {
  const uiLabel = useWorkspaceLabel();
  const q = useCampaigns({ limit });
  return <Queue title={uiLabel("Launch readiness")} query={q} scope={uiLabel("First 100 campaigns")} items={launches(q.data ?? [], now.getTime())} />;
}
function Administration() {
  const uiLabel = useWorkspaceLabel();
  const q = useUsers({ limit });
  const items = (q.data?.data ?? []).filter(u => u.isActive).map(u => ({
    title: [u.firstName, u.lastName].join(' ').trim() || u.email,
    href: '/settings/users#user=' + encodeURIComponent(u.id),
    reason: !u.roles?.length ? 'No assigned role' : !u.lastLoginAt ? 'No login recorded' : u.roles.map(r => r.name).join(', '),
    action: !u.roles?.length ? 'Check access' : !u.lastLoginAt ? 'Check onboarding' : 'Review permissions',
    rank: !u.roles?.length ? 4 : !u.lastLoginAt ? 3 : 1,
  }));
  return <Queue title={uiLabel("User access")} query={q} scope={uiLabel("First 100 users")} items={items} />;
}
function Sales({ now, role, user }: { now: Date; role: WorkspaceKey; user: string }) {
  const uiLabel = useWorkspaceLabel();
  const q = useDeals({ salesSnapshot: true, limit });
  const items = opportunities(q.data?.data ?? [], localDay(now), now.getTime(), role, user);
  return <Queue title={role === 'SALES_MANAGER' ? 'Team forecast risks' : role === 'SALES_REP' ? 'My next steps' : 'Pipeline watch'}
    query={q} scope={items.length + ' ' + uiLabel('open deals · Predictions used for priority expire after seven days')}
    items={items} explain={role !== 'READ_ONLY'} />;
}

export default function RoleWorkspace() {
  const uiLabel = useWorkspaceLabel();
  const user = useAuthStore(s => s.userId);
  const roles = useAuthStore(s => s.roles);
  const permissions = useAuthStore(s => s.permissions);
  const can = useAuthStore(s => s.hasPermission);
  const [selected, setSelected] = useState<WorkspaceKey>();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60000);
    return () => window.clearInterval(timer);
  }, []);
  if (!user || !permissions) return <Skeleton className="h-72" />;
  const choices = assigned(roles);
  const role = selected && choices.includes(selected) ? selected : choices[0]!;
  const home = workspaces[role];
  const source = home.source;
  return <div className="mx-auto max-w-screen-xl bg-surface p-4 text-on-surface md:p-7">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold">{uiLabel(home.title)}</h1>
      {choices.length > 1 && <select className="rounded-md border border-outline-variant bg-surface p-2"
        aria-label={uiLabel("Assigned workspace")} value={role} onChange={e => setSelected(e.target.value as WorkspaceKey)}>
        {choices.map(id => <option key={id} value={id}>{uiLabel(workspaces[id].title)}</option>)}
      </select>}
    </div>
    <nav aria-label={uiLabel("Workspace actions")} className="mt-4 flex flex-wrap gap-2">
      {home.links.map(([label, href, permission]) => can(permission) &&
        <Link className="rounded-md border border-outline-variant px-3 py-2 text-sm font-medium text-primary hover:underline" href={href} key={href}>{uiLabel(label)}</Link>)}
      <Link href="/notifications" className="px-3 py-2 text-sm text-primary hover:underline">{uiLabel("Notifications")}</Link>
    </nav>
    {role === 'SUPER_ADMIN' && <OnboardingChecklist />}
    {source !== 'none' && can(source + ':read') && (
      source === 'campaigns' ? <Marketing now={now} /> : source === 'tickets' ? <Customers now={now} /> :
      source === 'invoices' ? <Finance now={now} /> : source === 'users' ? <Administration /> :
        <Sales key={role} now={now} role={role} user={user} />
    )}
  </div>;
}
