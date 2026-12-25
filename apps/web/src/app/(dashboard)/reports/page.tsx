'use client';

import { useContext } from 'react';
import { NavigationLocale, useWorkspaceLabel } from '@/components/layout/navigation-locale';

import { BuilderLinks } from '@/components/layout/builder-links';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BarChart3, Download, FileBarChart } from 'lucide-react';
import { CRMCard, CRMEmptyState, CRMModuleShell, CRMPageHeader, CRMSidePanel, CRMTableShell } from '@/components/ui/crm';
import { useAuthStore } from '@/stores/auth.store';
import { useUsers } from '@/hooks/use-users';
import { formatCurrency } from '@/lib/format';
import { type SalesRow, reportCsv, summarizeSales } from '@/lib/sales-report';

const empty = { dateFrom: '', dateTo: '', user: '', stage: '', currency: '' };
const field = 'mt-1 block h-10 w-full min-w-0 rounded-md border border-outline-variant bg-surface px-2 text-sm';
type Report = { asOf?: string; period?: string; source?: string; performance: SalesRow[]; owners?: string[]; currencies?: string[] };

export default function ReportsPage() {
  const tr = useWorkspaceLabel();
  const allowed = useAuthStore(s => s.hasPermission('deals:read'));
  const actor = useAuthStore(s => JSON.stringify([s.tenantId, s.userId, s.roles, s.permissions]));
  if (!allowed) return (
    <section className="space-y-2 p-6">
      <h1 className="text-xl font-semibold">{tr('Sales reports')}</h1>
      <p role="alert">{tr('Your role cannot view this report. Ask your workspace administrator for access.')}</p>
    </section>
  );
  return <AuthorizedReportsPage key={actor} />;
}

function AuthorizedReportsPage() {
  const tr = useWorkspaceLabel();
  const locale = useContext(NavigationLocale);
  const { userId, tenantId, accessToken, hasPermission, permissions } = useAuthStore();
  const users = useUsers({ limit: 100 });
  const people = new Map((users.data?.data ?? []).map(u => [u.id, [u.firstName, u.lastName].join(' ').trim() || u.email]));
  const [draft, setDraft] = useState(empty);
  const [filters, setFilters] = useState(empty);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const query = useQuery<Report>({
    queryKey: ['reports', 'performance', tenantId, userId, permissions, filters],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams(Object.entries(filters).filter(([,value]) => !!value));
      const res = await fetch('/api/reports/performance?' + params, {
        signal, cache: 'no-store',
        headers: {
          ...(tenantId ? { 'x-tenant-id': tenantId } : {}),
          ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}),
        },
      }).catch(() => { throw new Error('Sales data is unavailable. Please retry.'); });
      if (res.status === 403) throw new Error('Your role cannot view this report. Ask your workspace administrator for access.');
      if (res.status === 401) throw new Error('Your session has expired. Sign in to view reports.');
      if (!res.ok) throw new Error('Sales data is unavailable. Please retry.');
      const body = await res.json().catch(() => null);
      if (!Array.isArray(body?.performance)) throw new Error('Incomplete sales report. Please retry.');
      return body;
    },
    retry: false,
  });
  const rows = (query.data?.performance ?? []).map(r => ({
    ...r, ownerName: people.get(r.ownerId) ?? (r.ownerId === r.ownerName || r.ownerName === 'Unassigned' ? tr('Unknown owner') : r.ownerName),
  })).filter(r => [r.customer,r.customerSubtitle,r.ownerName,r.status,tr(r.status)].join(' ').toLowerCase().includes(search.toLowerCase().trim()));
  const summary = summarizeSales(rows);
  const pages = Math.max(1, Math.ceil(rows.length / 25));
  const current = Math.min(page, pages);
  const dirty = Object.keys(empty).some(key => draft[key as keyof typeof draft] !== filters[key as keyof typeof filters]);
  const canExport = hasPermission('data:export');
  function submit(e: FormEvent) {
    e.preventDefault();
    setPage(1);
    if (dirty) setFilters(draft);
    else void query.refetch();
  }
  function download() {
    if (!canExport || dirty || !rows.length) return;
    const url = URL.createObjectURL(new Blob(['\uFEFF', reportCsv(rows)], {type:'text/csv;charset=utf-8'}));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sales-performance.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <div className="pt-4"><CRMModuleShell sidebar={
    <CRMSidePanel title={tr('Report filters')} description={tr('Your accessible deals')}>
      <form className="mt-4 space-y-4 text-sm" onSubmit={submit}>
        <label className="block">{tr('Close date from')}<input className={field} type="date" value={draft.dateFrom} max={draft.dateTo || undefined} onChange={e=>setDraft({...draft,dateFrom:e.target.value})}/></label>
        <label className="block">{tr('Close date through')}<input className={field} type="date" value={draft.dateTo} min={draft.dateFrom || undefined} onChange={e=>setDraft({...draft,dateTo:e.target.value})}/></label>
        <label className="block">{tr('Sales rep')}<select className={field} value={draft.user} onChange={e=>setDraft({...draft,user:e.target.value})}>
          <option value="">{tr('All visible reps')}</option>
          {(query.data?.owners ?? (draft.user ? [draft.user] : [])).map(id=><option key={id} value={id}>{people.get(id) || tr('Unknown owner')}</option>)}
        </select></label>
        <label className="block">{tr('Status')}<select className={field} value={draft.stage} onChange={e=>setDraft({...draft,stage:e.target.value})}>
          <option value="">{tr('All statuses')}</option><option value="CLOSED WON">{tr('Closed won')}</option><option value="CLOSED LOST">{tr('Closed lost')}</option><option value="IN PROGRESS">{tr('In progress')}</option>
        </select></label>
        <label className="block">{tr('Currency')}<select className={field} value={draft.currency} onChange={e=>setDraft({...draft,currency:e.target.value})}>
          <option value="">{tr('All currencies')}</option>
          {(query.data?.currencies ?? (draft.currency ? [draft.currency] : [])).map(code=><option key={code}>{code}</option>)}
        </select></label>
        <button disabled={query.isFetching} className="w-full rounded-md bg-primary py-2 font-semibold text-on-primary" type="submit">{tr('Generate Report')}</button>
        <button className="w-full text-primary" type="button" onClick={()=>{setDraft(empty);setFilters(empty);setSearch('');setPage(1)}}>{tr('Clear filters')}</button>
      </form>
    </CRMSidePanel>
  }>
    <CRMPageHeader icon={FileBarChart} title={tr('Sales performance')}
      description={tr('Actual close dates for closed deals and expected close dates for open deals. Amounts stay in their original currencies.')}
      actions={<>
        <BuilderLinks />
        <input type="search" aria-label={tr('Search deals')} placeholder={tr('Search deals…')} value={search} onChange={e=>{setSearch(e.target.value);setPage(1)}} className="max-w-full rounded-md border border-outline-variant bg-surface px-3 py-2"/>
        {canExport && <button className="inline-flex items-center gap-2 rounded-md border border-outline-variant px-3 py-2 disabled:opacity-50" disabled={dirty||!rows.length||query.isFetching} onClick={download}><Download size={16}/> {tr('Export')}</button>}
      </>}/>
    <p className="my-2 text-sm">{tr('Opportunity amounts reflect deal values. Use approved orders for net bookings and invoices for tax, billed amounts and collections.')}</p>
    {dirty && <p className="my-2 text-sm" role="status">{tr('Filters changed. Generate the report to update the results.')}</p>}
    {query.isPending ? <p role="status">{tr('Loading sales performance…')}</p> : query.error ?
      <div role="alert" className="p-4">{tr(query.error.message)} {(!query.error.message.startsWith('Your ')) && <button className="text-primary underline" onClick={()=>void query.refetch()}>{tr('Retry')}</button>}</div>
    : !rows.length ? <CRMEmptyState icon={BarChart3} title={tr('No sales performance records')} description={tr('Check filters, team assignments and your record visibility.')}/> :
    <>
      <div className="my-4 grid gap-3 xl:grid-cols-2">
        {summary.map(s=><CRMCard key={s.currency} title={s.currency+' · '+s.count+' '+tr(s.count===1?'deal':'deals')}>
          <p className="text-xs text-on-surface-variant">
            {tr(query.data?.source ?? 'Sales')} · {(query.data?.period ?? 'All dates').split(' – ').map(part => tr(part)).join(' – ')} · {query.data?.asOf ? new Date(query.data.asOf).toLocaleString(locale) : tr('Time unavailable')}
            {' '}· {s.count}/{rows.length} {tr('rows in')} {s.currency} · {tr('Native amounts, 0 FX exclusions')}
          </p>
          <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
            <div>{tr('Won deal value')}<strong className="block text-lg tabular-nums">{formatCurrency(s.won,s.currency,locale)}</strong></div>
            <div>{tr('Open pipeline')}<strong className="block text-lg tabular-nums">{formatCurrency(s.open,s.currency,locale)}</strong></div>
          </div>
          <div className="mt-3 flex h-2 overflow-hidden rounded-full bg-surface-container-high" aria-hidden="true">
            <div className="bg-primary" style={{width:(100*s.wonCount/s.count)+'%'}}/><div className="bg-sky-500" style={{width:(100*s.openCount/s.count)+'%'}}/>
          </div>
          <p className="mt-2 text-xs">{s.wonCount} {tr('won')} · {s.openCount} {tr('in progress')} · {s.count-s.wonCount-s.openCount} {tr('lost')}</p>
        </CRMCard>)}
      </div>
      {summary.reduce((sum,g)=>sum+g.count,0)!==rows.length && <p role="status">{tr('Deals without a visible amount and currency are excluded from totals.')}</p>}
      <CRMTableShell>
        <table className="w-full text-start text-sm"><thead><tr>{['Deal','Amount','Close date','Sales rep','Status'].map(h=><th key={h} className="p-3">{tr(h)}</th>)}</tr></thead>
          <tbody>{rows.slice((current-1)*25,current*25).map(r=><tr key={r.id} className="border-t border-outline-variant">
            <td className="p-3"><Link className="font-semibold text-primary" href={'/deals/'+encodeURIComponent(r.id)}>{r.customer}</Link><span className="block text-xs">{r.customerSubtitle}</span></td>
            <td className="whitespace-nowrap p-3 tabular-nums">{r.currency && r.dealValue!=null ? formatCurrency(r.dealValue,r.currency,locale):'—'}</td>
            <td className="p-3">{r.date?.slice(0,10)||'—'}</td><td className="p-3">{r.ownerName}</td><td className="p-3">{tr(r.status)}</td>
          </tr>)}</tbody>
        </table>
      </CRMTableShell>
      <div className="mt-3 flex items-center justify-end gap-4 text-sm"><span>{rows.length} {tr(rows.length===1?'deal':'deals')} · {current} / {pages}</span><button className="disabled:opacity-50" disabled={current<=1} onClick={()=>setPage(current-1)}>{tr('Previous')}</button><button className="disabled:opacity-50" disabled={current>=pages} onClick={()=>setPage(current+1)}>{tr('Next')}</button></div>
    </>}
  </CRMModuleShell></div>;
}
