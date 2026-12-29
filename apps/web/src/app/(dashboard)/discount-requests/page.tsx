'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import { DiscountRequestCard } from '@/components/approvals/DiscountRequestCard';
import { RecordPicker } from '@/components/crm/record-picker';
import type { PaginatedResult } from '@nexus/shared-types';

type RequestRow = {
  id: string; quoteId: string; quote?: { quoteNumber: string; currency: string };
  reasonLabel: string; requestedDiscountPercent: string; requestedDiscountAmount: string;
  createdAt: string; winningProbabilityIfApproved: number; status: string;
};

export default function DiscountRequestsPage() {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const canRead = useAuthStore(s => s.hasPermission('quotes:read'));
  if (!canRead) return <p role="alert">You need quote access to view discount requests.</p>;
  return <Suspense fallback={<p>Loading discount requests…</p>}>
    <Workspace key={JSON.stringify([tenant, actor])} tenant={tenant} actor={actor} />
  </Suspense>;
}

function Workspace({ tenant, actor }: {tenant?: string | null; actor?: string | null}) {
  const can = useAuthStore(s => s.hasPermission);
  const params = useSearchParams();
  const [deal, setDeal] = useState(can('deals:read') ? params.get('dealId') ?? '' : '');
  const [initial, setInitial] = useState(params.get('quoteId') ?? '');
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const client = useQueryClient();
  const history = useQuery({
    queryKey: ['discount-requests', tenant, actor, status, page],
    enabled: Boolean(tenant && actor),
    queryFn: ({signal}) => apiClients.finance.get<PaginatedResult<RequestRow>>('/discount-requests', {
      params:{status:status || undefined, page, limit:20, sortDir:'desc'},signal,
    }),
  });
  return <main className="space-y-5 p-5">
    <header className="flex flex-wrap items-center justify-between gap-4">
      <div><h1 className="text-2xl font-semibold">Discount requests</h1>
        <p className="text-sm text-on-surface-variant">Choose a draft or narrow down the available quotes by deal.</p>
      </div>
      {can('approvals:read') && <Link className="text-sm text-primary underline" href="/approvals">Review approvals</Link>}
    </header>
    <div className="grid gap-5 xl:grid-cols-3">
      {can('quotes:update') && <div className="space-y-4">
        {can('deals:read') && <div className="space-y-2">
          <RecordPicker field="dealId" value={deal} label="Filter drafts by deal" onChange={id=>{setDeal(id);setInitial('');}}/>
          {deal && <button className="text-sm underline" onClick={()=>{setDeal('');setInitial('');}}>Show all drafts</button>}
        </div>}
        {can('quotes:create') && <Link className="block text-primary underline" href={deal ? '/quotes/new?dealId='+encodeURIComponent(deal) : '/quotes/new'}>
          {deal ? 'Create a priced quote for this deal' : 'Create a priced quote'}
        </Link>}
        <DiscountRequestCard key={deal} dealId={deal} initialQuoteId={initial} onCreated={()=>{
          setStatus('');setPage(1);
          void client.invalidateQueries({queryKey:['discount-requests',tenant,actor]});
          void client.invalidateQueries({queryKey:['quotes']});
        }}/>
      </div>}
      <section className={can('quotes:update') ? 'min-w-0 xl:col-span-2' : 'min-w-0 xl:col-span-3'}>
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
          <h2 className="font-semibold">Request history</h2>
          <select aria-label="Request status" className="rounded border bg-surface p-2 text-sm" value={status}
            onChange={event=>{setStatus(event.target.value);setPage(1);}}>
            <option value="">All statuses</option>
            {['PENDING','APPROVED','REJECTED','CANCELLED','EXPIRED'].map(value=><option key={value} value={value}>{value.toLowerCase()}</option>)}
          </select>
        </div>
        {history.isError ? <button className="underline" onClick={()=>void history.refetch()}>Requests unavailable. Retry</button> :
          !history.data ? <p role="status">Loading requests…</p> : <>
            <div className="overflow-x-auto"><table className="w-full text-start text-sm">
              <thead><tr>{['Quote','Requested','Reason','Win estimate','Status'].map(title=><th className="p-2 text-start" key={title}>{title}</th>)}</tr></thead>
              <tbody>{history.data.data.map(row=><tr className="border-t border-outline-variant" key={row.id}>
                <td className="p-2"><Link className="text-primary underline" href={'/quotes/'+encodeURIComponent(row.quoteId)}>{row.quote?.quoteNumber || 'Open quote'}</Link>
                  <time className="block text-xs" dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleDateString()}</time></td>
                <td className="p-2">{row.requestedDiscountPercent}%
                  {row.quote?.currency && <div className="text-xs">{row.quote.currency} {row.requestedDiscountAmount}</div>}</td>
                <td className="p-2">{row.reasonLabel}</td><td className="p-2">{row.winningProbabilityIfApproved}%</td>
                <td className="p-2 capitalize">{row.status.toLowerCase()}</td>
              </tr>)}</tbody>
            </table></div>
            {!history.data.data.length && <p className="py-6">No requests match this view.</p>}
            <div className="mt-3 flex justify-end gap-4 text-sm">
              <button disabled={page<=1} onClick={()=>setPage(page-1)}>Previous</button>
              <span>Page {page}</span>
              <button disabled={page>=history.data.totalPages} onClick={()=>setPage(page+1)}>Next</button>
            </div>
          </>}
      </section>
    </div>
  </main>;
}
