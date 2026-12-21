'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { lookup } from '@/lib/lookup';
import { formatDateTime } from '@/lib/format';
import { useAuthStore } from '@/stores/auth.store';
import type { Quote } from '@/hooks/use-quotes';
import { Button } from '@/components/ui/button';

export function deliveryException(status?: string) {
  return status === 'FAILED' || status === 'HELD' || status === 'SUPPRESSED';
}

export function deliveryAction(status?: string) {
  if (status === 'FAILED') return 'Delivery failed. Check the buyer and retry.';
  if (status === 'HELD') return 'Delivery on hold. Ask an administrator to recheck eligibility in the outbox.';
  if (status === 'SUPPRESSED') return 'Delivery suppressed. Verify the buyer and consent before further outreach.';
  if (status === 'DELIVERED') return 'Delivered. Waiting for buyer acceptance.';
  if (status === 'SENT' || status === 'ACCEPTED') return 'Mail service accepted. Awaiting delivery confirmation.';
  if (['PENDING', 'QUEUED', 'PROCESSING'].includes(status ?? '')) return 'Awaiting email delivery.';
  return 'Check delivery before contacting the buyer.';
}

async function followUp(id: string, signal: AbortSignal) {
  const result = await apiClients.activities.get<{ data: { dueDate: string | null }[] }>('/activities', {
    params: { entityType: 'QUOTE', entityId: id, status: 'OPEN', sortBy: 'dueDate', sortDir: 'asc', limit: 1 }, signal,
  });
  return result.data[0]?.dueDate ?? null;
}

// Only open offers on the visible page need receipts. Bound concurrency and keep
// unavailable activity data separate from a confirmed gap in follow-up.
export function useOfferSummaries(rows: Quote[]) {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const read = useAuthStore(s => s.hasPermission('activities:read'));
  const ids = rows.filter(q => ['SENT', 'VIEWED'].includes(q.status)).map(q => q.id);
  const query = useQuery({
    queryKey: ['quotes', 'offer-summaries', tenant, actor, read, ids],
    enabled: ids.length > 0,
    staleTime: 15_000,
    queryFn: ({ signal }) => lookup(ids, async id => {
      const [receipt, date] = await Promise.all([
        apiClients.comms.get<{ status: string }>('/quote-delivery/' + id, { signal }).catch(() => undefined),
        read ? followUp(id, signal).catch(() => undefined) : undefined,
      ]);
      return { delivery: receipt?.status, date };
    }, signal),
  });
  return function OfferSummary(id: string) {
    if (!ids.includes(id)) return null;
    const info = query.data?.[id];
    const owner = rows.find(row => row.id === id)?.ownerId;
    return <Link className="mt-1 block max-w-56 text-xs text-primary underline" href={'/quotes/' + id}>
      {query.isLoading ? 'Checking delivery…' : deliveryAction(info?.delivery)}
      {deliveryException(info?.delivery) && <span className="block text-error">
        Delivery owner · {owner && owner === actor ? 'You' : owner || 'Unassigned'}
      </span>}
      {read && !query.isLoading && <span className="block">{info?.date === undefined ? 'Follow-up unavailable' :
        info.date ? 'Follow up ' + formatDateTime(info.date) : 'No follow-up date'}</span>}
    </Link>;
  };
}

export function OfferFollowUp({ quote }: { quote: Quote }) {
  const qc = useQueryClient();
  const actor = useAuthStore(s => s.userId);
  const can = useAuthStore(s => s.hasPermission);
  const read = can('activities:read');
  const [date, setDate] = useState('');
  const next = useQuery({
    queryKey: ['activities', 'offer', quote.tenantId, actor, quote.id],
    enabled: read,
    queryFn: ({ signal }) => followUp(quote.id, signal),
  });
  const schedule = useMutation({
    mutationFn: () => apiClients.activities.post('/activities', {
      type: 'TASK', subject: 'Follow up on quote ' + quote.quoteNumber, ownerId: actor,
      entityType: 'QUOTE', entityId: quote.id, dealId: quote.dealId, accountId: quote.accountId,
      dueDate: new Date(date).toISOString(),
    }),
    onSuccess: async () => {
      setDate('');
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['activities'] }),
        qc.invalidateQueries({ queryKey: ['quotes', 'offer-summaries'] }),
      ]);
    },
  });
  if (!read) return null;
  if (next.isError) return <button className="underline" onClick={() => void next.refetch()}>Follow-up unavailable. Retry</button>;
  if (next.isLoading) return <p>Checking follow-up…</p>;
  if (next.data) return <p>Follow up {formatDateTime(next.data)}</p>;
  return <div className="flex flex-wrap items-center gap-2 text-sm">
    <span>No follow-up date</span>
    {actor && can('activities:create') && <>
      <label>Follow up in my local time <input className="rounded border p-1" type="datetime-local"
        value={date} onChange={event => setDate(event.target.value)} /></label>
      <Button type="button" disabled={!date || schedule.isPending} onClick={() => schedule.mutate()}>Add my task</Button>
    </>}
    {schedule.error && <span role="alert">Could not save the follow-up.</span>}
  </div>;
}
