'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

export interface Observation {
  weekStart: string;
  observedAt: string;
  amount: string | null;
  currency: string | null;
  stageName: string | null;
  expectedCloseDate: string | null;
}

export function movement(current: Observation, previous?: Observation) {
  if (!previous) return 'First shown';
  if (Date.parse(current.weekStart) - Date.parse(previous.weekStart) !== 604800000) return 'Missing week';
  if (!current.expectedCloseDate || !previous.expectedCloseDate) return 'Unavailable';
  const days = (Date.parse(current.expectedCloseDate.slice(0,10)) - Date.parse(previous.expectedCloseDate.slice(0,10))) / 86400000;
  if (!Number.isFinite(days)) return 'Unavailable';
  return !days ? 'Unchanged' : Math.abs(days) + (days > 0 ? ' days later' : ' days earlier');
}

export function WeeklyHistory({dealId}:{dealId:string}) {
  const tenant = useAuthStore(s=>s.tenantId);
  const user = useAuthStore(s=>s.userId);
  const query = useQuery({
    queryKey: ['deals', tenant, user, dealId, 'weekly'],
    queryFn: () => api.get<Observation[]>('/deals/' + dealId + '/field-history?view=weekly'),
  });
  const rows = query.data ?? [];
  return (
    <section className="overflow-x-auto rounded-lg border border-outline-variant bg-surface p-4">
      <h3 className="font-semibold">Weekly pipeline movement</h3>
      <p className="mb-3 text-sm text-on-surface-variant">First observation per UTC week. Changes compare consecutive observed weeks.</p>
      {query.isPending ? <p>Loading weekly history…</p> : query.isError ?
        <p role="alert">Weekly history unavailable. <button type="button" onClick={() => void query.refetch()} className="underline">Retry</button></p> :
        !rows.length ? <p>No weekly observations yet.</p> :
        <table className="w-full text-start text-sm">
          <thead><tr>{['Observed (UTC)','Stage','Amount','Expected close','Close date movement'].map(h =>
            <th key={h} className="p-2 text-start">{h}</th>)}</tr></thead>
          <tbody>{rows.map((row,i)=><tr key={row.weekStart} className="border-t border-outline-variant">
            <td className="p-2">{row.observedAt.slice(0,10)}</td>
            <td className="p-2">{row.stageName || '—'}</td>
            <td className="p-2 tabular-nums">{row.amount != null && row.currency ? row.currency+' '+row.amount : '—'}</td>
            <td className="p-2">{row.expectedCloseDate?.slice(0,10) ?? '—'}</td>
            <td className="p-2">{movement(row,rows[i+1])}</td>
          </tr>)}</tbody>
        </table>}
    </section>
  );
}
