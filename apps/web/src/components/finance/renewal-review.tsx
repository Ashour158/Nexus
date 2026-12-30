'use client';

import Link from 'next/link';
import { RenewalSupport } from './renewal-support';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PaginatedResult } from '@nexus/shared-types';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import { collectPages } from '@/lib/collect-pages';
import { formatDateTime } from '@/lib/format';
import { useDealFinance } from '@/hooks/use-deal-finance';
import type { RenewalContract } from './ContractSettlementDialog';

type Term = Pick<RenewalContract, 'renewalNoticeDays' | 'endDate'> & { id: string; status: string };
const day = 86_400_000;
function endDay(c: Term) {
  const time = c.status === 'ACTIVE' && c.endDate ? Date.parse(c.endDate) : NaN;
  return Number.isFinite(time) ? Math.floor(time / day) : Infinity;
}
function deadline(c: Term) {
  return endDay(c) - (c.renewalNoticeDays ?? 30);
}

// Use settlement-worker UTC day boundaries, including the whole notice day.
export function renewalAgenda<T extends Term>(rows: T[], now: number) {
  const today = Math.floor(now / day);
  const ordered = [...rows].sort((a, b) => deadline(a) - deadline(b) || a.id.localeCompare(b.id));
  return {
    ordered,
    due: ordered.filter(row => deadline(row) <= today),
    expiring: ordered.filter(row => endDay(row) >= today && endDay(row) <= today + 30),
  };
}

type Quote = { id: string; version: number; quoteNumber: string; status: string; dealId: string; renewalContractId?: string; renewalFor?: string };
type Activity = { id: string; type: string; subject: string; completedAt?: string; endDate?: string; dueDate?: string };
const contactTypes = new Set(['CALL', 'EMAIL', 'MEETING', 'DEMO', 'NEGOTIATION', 'CONFERENCE', 'LUNCH']);

async function visibleInteractions(filter: Record<string, string>, signal: AbortSignal) {
  const rows = await collectPages<Activity>(page => apiClients.activities.get<PaginatedResult<Activity>>('/activities', {
    params: { ...filter, status: 'COMPLETED', page, limit: 100 }, signal,
  }), signal);
  return rows.data.filter(row => contactTypes.has(row.type));
}

function PrepareTerm({ contractId, offer }: { contractId: string; offer: Quote }) {
  const can = useAuthStore(s => s.hasPermission);
  const qc = useQueryClient();
  const prepare = useMutation({
    mutationFn: () => apiClients.finance.post<{ id: string; contractNumber: string; status: string }>(
      '/contracts/' + encodeURIComponent(contractId) + '/renewal-handoff',
      { quoteId: offer.id, expectedVersion: offer.version }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['contracts'] }),
  });
  if (!can('contracts:create') || !can('contracts:update') || !can('quotes:read')) return null;
  return <div className="space-y-1">
    <p>Prepare the next term from the confirmed order. A separate signer must approve it. Current subscriptions stay unchanged.</p>
    {prepare.data ? <Link className="text-primary underline" href={'/contracts?contractId=' + encodeURIComponent(prepare.data.id)}>
      Review {prepare.data.contractNumber} · {prepare.data.status}
    </Link> : <button type="button" className="text-primary underline" disabled={prepare.isPending} onClick={() => prepare.mutate()}>
      {prepare.isPending ? 'Checking order…' : 'Prepare or open next contract'}
    </button>}
    {prepare.isError && <p role="alert">Could not confirm the next contract. Check the current offer, order and access before retrying.</p>}
  </div>;
}

function RenewalContext({ contract }: { contract: RenewalContract }) {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const dealId = contract.renewalDealId;
  const quotes = useDealFinance<Quote>('quotes', dealId || '');
  const offer = quotes.data?.data.find(row => row.renewalContractId === contract.id && row.renewalFor &&
    Date.parse(row.renewalFor) === Date.parse(contract.endDate!));
  const key = ['activities', 'renewal', tenant, actor, contract.accountId, dealId];
  const last = useQuery({
    queryKey: [...key, 'last'],
    retry: false,
    queryFn: async ({ signal }) => {
      const interactions = (await Promise.all([
        visibleInteractions({ accountId: contract.accountId }, signal),
        dealId ? visibleInteractions({ dealId }, signal) : [],
      ])).flat();
      const dates = interactions.map(row => Date.parse(row.completedAt || row.endDate || '')).filter(Number.isFinite);
      return dates.length ? formatDateTime(dates.reduce((a,b) => Math.max(a,b))) :
        interactions.length ? 'Date unavailable' : 'None recorded';
    },
  });
  const next = useQuery({
    queryKey: [...key, contract.id, 'next'],
    retry: false,
    queryFn: async ({ signal }) => {
      const first = async (params: Record<string, string>) => {
        const result = await apiClients.activities.get<PaginatedResult<Activity>>('/activities', {
          params: { ...params, type: 'TASK', status: 'OPEN', sortBy: 'dueDate', sortDir: 'asc', limit: 1 }, signal,
        });
        return result.data[0];
      };
      const rows = await Promise.all([first({ entityType: 'CONTRACT', entityId: contract.id }), dealId ? first({ dealId }) : null]);
      const date = (item: Activity) => item.dueDate ? Date.parse(item.dueDate) : Infinity;
      return rows.filter((row): row is Activity => !!row).sort((a,b) => date(a) - date(b))[0] ?? null;
    },
  });
  return <div className="mt-1 space-y-1">
    <RenewalSupport contract={contract} />
    <p>Last account or renewal contact · {last.isError ? 'Unavailable' : last.data ?? 'Checking…'}</p>
    <p>Next renewal task · {next.isError ? 'Unavailable' : next.isLoading ? 'Checking…' : next.data ?
      next.data.subject + ' · ' + (next.data.dueDate ? formatDateTime(next.data.dueDate) : 'No due date') : 'None scheduled'}</p>
    <p>Renewal quote · {!dealId ? 'Link a renewal deal first' : quotes.data?.hierarchyUnavailable ? 'Team lookup failed. Quote history incomplete.' : quotes.isError ? 'Unavailable' : quotes.isLoading ? 'Checking…' :
      offer ? <Link className="text-primary underline" href={'/quotes/' + offer.id}>{offer.quoteNumber} · {offer.status}</Link> : 'No current offer'}</p>
    {offer?.status === 'CONVERTED' && !quotes.isError && !quotes.data?.hierarchyUnavailable &&
      <PrepareTerm key={[tenant, actor, contract.id, offer.id, offer.version].join(':')} contractId={contract.id} offer={offer} />}
    {(last.isError || next.isError || quotes.isError || quotes.data?.hierarchyUnavailable) && <button className="underline" onClick={() => {
      if (last.isError) void last.refetch();
      if (next.isError) void next.refetch();
      if (quotes.isError || quotes.data?.hierarchyUnavailable) void quotes.refetch();
    }}>Retry missing details</button>}
  </div>;
}

export function RenewalReview({ contract, now }: { contract: RenewalContract & { status: string }; now: number }) {
  const [expanded, setExpanded] = useState(false);
  const notice = deadline(contract);
  if (!Number.isFinite(notice)) return null;
  const due = notice <= Math.floor(now / day);
  const action = contract.renewalDealId ? 'Review renewal deal' : contract.autoRenew ? 'Confirm automatic renewal' : 'Prepare renewal';
  return <div className="min-w-48 text-xs">
    <p className={due ? 'font-semibold text-warning' : 'text-on-surface-variant'}>
      {due && 'Action due · '}
      {contract.renewalDealId ? <Link className="underline" href={'/deals/' + contract.renewalDealId}>{action}</Link> : action}
      {' by '}{new Date(notice * day).toISOString().slice(0, 10)}
    </p>
    <button className="text-primary underline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? 'Hide' : 'Show'} contact, task, quote and support risk
    </button>
    {expanded && <RenewalContext contract={contract} />}
  </div>;
}
