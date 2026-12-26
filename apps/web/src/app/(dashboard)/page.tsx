'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { BuilderLinks } from '@/components/layout/builder-links';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { CalendarDays, Plus } from 'lucide-react';
import { useDeals } from '@/hooks/use-deals';
import { useAccounts } from '@/hooks/use-accounts';
import { useActivities } from '@/hooks/use-activities';
import { useUsers } from '@/hooks/use-users';
import { usePipelines } from '@/hooks/use-pipelines';
import { PermissionDenied } from '@/components/ui/permission-denied';
import { useBaseCurrency } from '@/hooks/use-base-currency';
import { useAuthStore } from '@/stores/auth.store';
import { Skeleton } from '@/components/ui/skeleton';
import { OnboardingChecklist } from '@/components/onboarding/onboarding-checklist';
import { TeamOverview } from '@/components/dashboard/team-overview';
import { MyDay } from '@/components/dashboard/my-day';
import { CAIRO, cairoDay, stageInfo, type SalesDeal } from '@/components/dashboard/sales-model';
import '@/styles/dashboard.css';

export default function DashboardPage() {
  const canReadDeals = useAuthStore(s => s.hasPermission('deals:read'));
  return canReadDeals ? <SalesDashboard /> : <PermissionDenied />;
}

function SalesDashboard() {
  const canReadActivities = useAuthStore(s => s.hasPermission('activities:read'));
  const canManageSetup = useAuthStore(s => s.hasPermission('settings:update'));
  const uiLabel = useWorkspaceLabel();
  const [myDay, setMyDay] = useState(false);
  const [visited, setVisited] = useState(false);
  const [selected, setSelected] = useState('');
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const today = cairoDay(now);
  const userId = useAuthStore((s) => s.userId);
  const tenantId = useAuthStore(s => s.tenantId);
  const roles = useAuthStore(s => s.roles);
  const preference = tenantId && userId ? 'nexus:dashboard:' + tenantId + ':' + userId : '';
  useEffect(() => {
    if (!preference) return;
    const seller = roles.some(role => /^(sales[ _-]?rep|seller|sdr|account[ _-]?executive)$/i.test(role));
    let saved: string | null = null;
    try { saved = localStorage.getItem(preference); } catch { /* storage disabled */ }
    const personal = canReadActivities && (saved ? saved === 'day' : seller);
    setVisited(personal);
    setMyDay(personal);
  }, [preference, roles, canReadActivities]);
  function chooseView(personal: boolean) {
    if (personal) setVisited(true);
    setMyDay(personal);
    try { if (preference) localStorage.setItem(preference, personal ? 'day' : 'team'); } catch { /* session only */ }
  }
  const canCreate = useAuthStore((s) => s.hasPermission('deals:create'));
  const deals = useDeals({ salesSnapshot: true, limit: 100 });
  const recent = useActivities({ limit: 100 }, { enabled: canReadActivities });
  const users = useUsers({ limit: 100 });
  const accounts = useAccounts({ limit: 100 });
  const pipelines = usePipelines();
  const names = new Map((accounts.isError || accounts.isPlaceholderData ? [] : accounts.data?.data ?? []).map((a) => [a.id, a.name]));
  const dealsUnavailable = deals.isError || deals.isPlaceholderData;
  const loaded: SalesDeal[] = (dealsUnavailable ? [] : deals.data?.data ?? []).map((d: SalesDeal) => ({
    ...d, accountName: d.accountName || d.account?.name || names.get(d.accountId),
  }));
  const base = useBaseCurrency();
  const currencies = [...new Set(loaded.map((d) => d.currency))].sort();
  if (base.data && !currencies.includes(base.data)) currencies.push(base.data);
  const currency = currencies.includes(selected) ? selected : base.data || currencies[0] || '';
  const activities = canReadActivities && !recent.isError && !recent.isPlaceholderData ? recent.data?.data ?? [] : [];
  const stages = stageInfo(loaded, pipelines.data ?? []);
  const owners = new Map((users.data?.data ?? []).map((u) => [u.id, [u.firstName, u.lastName].join(' ').trim() || u.email]));
  for (const deal of loaded) {
    if (!owners.has(deal.ownerId)) {
      owners.set(deal.ownerId, deal.ownerName || (deal.ownerId === userId ? 'Me' : 'Unknown owner · ' + (deal.ownerId || '').slice(-5)));
    }
  }

  return (
    <div className="sales-dashboard bg-surface text-on-surface">
      <div className="dashhead">
        <h1>{uiLabel("Dashboard")}</h1>
        <BuilderLinks />
        <Link className="text-xs font-medium text-primary hover:underline" href="/dashboard/executive">{uiLabel("Executive summary")}</Link>
        {canReadActivities && <div className="switcher" role="group" aria-label={uiLabel("Dashboard view")}>
          <button aria-pressed={!myDay} onClick={() => chooseView(false)}>{uiLabel("Team overview")}</button>
          <button aria-pressed={myDay} onClick={() => chooseView(true)}>{uiLabel("My day")}</button>
        </div>}
        <span className="stamp ln end">
          <CalendarDays size={15} />
          {now.toLocaleDateString('en-GB', { timeZone: myDay ? undefined : CAIRO, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}
        </span>
        {currencies.length > 1 && (
          <select aria-label={uiLabel("Dashboard currency")} className="rounded-lg border border-outline-variant bg-surface px-2 py-1"
            value={currency} onChange={(e) => setSelected(e.target.value)}>
            {currencies.map((code) => <option key={code}>{code}</option>)}
          </select>
        )}
        {(canCreate || process.env.NODE_ENV === 'development') && (
          <Link className="ln text-primary" href="/deals/new" aria-label={uiLabel("New deal")}><Plus size={16} />{uiLabel("New deal")}</Link>
        )}
      </div>
      {deals.isError && (
        <p role="alert" className="bg-error-container px-5 py-3 text-on-error-container">
          {uiLabel("Could not load deals.")} <button onClick={() => void deals.refetch()} className="underline">{uiLabel("Retry")}</button>
        </p>
      )}
      <div hidden={myDay}>
        {deals.isLoading ? <Skeleton className="h-72 w-full" /> : !dealsUnavailable && (
          <TeamOverview key={currency} openTotal={deals.data?.openTotals?.[currency]} records={loaded.filter((d) => d.currency === currency)}
            activities={activities} stages={stages} owners={owners} currency={currency} today={today} />
        )}
        {canReadActivities && <details className="border-t border-outline-variant p-5">
          <summary className="cursor-pointer font-semibold">{uiLabel("Recent activity")}</summary>
          {recent.isError ? <button className="py-2 text-primary" onClick={() => void recent.refetch()}>{uiLabel("Retry loading activities")}</button>
            : recent.isLoading ? <Skeleton className="h-20" />
            : activities.length === 0 ? <p className="py-2">{uiLabel("No activity yet.")}</p>
            : activities.slice(0, 5).map((a) => (
              <Link key={a.id} className="ln border-b border-outline-variant py-2" href={a.dealId ? '/deals/' + a.dealId : '/activities'}>
                <span>{a.subject}</span><span className="small">{owners.get(a.ownerId)}</span>
                <span className="small end">{new Date(a.createdAt).toLocaleDateString('en-GB', { timeZone: CAIRO })}</span>
              </Link>
            ))}
          <Link className="inline-block pt-3 text-primary" href="/activities">{uiLabel("All activities")}</Link>
        </details>}
      </div>
      {canReadActivities && visited && (
        <div hidden={!myDay}>
          {userId ? (
            <MyDay key={preference} userId={userId} now={now} today={today} stages={stages} deals={loaded} currency={currency} dealsUnavailable={dealsUnavailable} />
          ) : <p className="p-5">{uiLabel("Sign in to see your follow-ups.")}</p>}
        </div>
      )}
      <div className="px-5 empty:hidden [&:not(:empty)]:py-4">{canManageSetup && <OnboardingChecklist />}</div>
    </div>
  );
}
