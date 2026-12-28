'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { formatDateTime } from '@/lib/format';

const labels = {
  LABOR: 'Labor', PARTS: 'Parts', TRAVEL: 'Travel', VENDOR: 'Vendor', OTHER: 'Other direct cost',
  REVENUE: 'Recognized service revenue',
};
type Line = {
  id: string; sourceLine: string; amount: string; currency: string; category: keyof typeof labels;
  workAuthorization?: { serviceCaseRef: string; verifiedById: string; verifiedAt: string } | null;
  actorId: string; createdAt: string; reversed: boolean; reason: string | null;
};
type Statement = {
  bySource?: Array<{ source: 'CRM' | 'DESK'; currency: string; costs: string; revenue: string;
    labor: string | null; contribution: string | null; marginPercent: string | null }>;
  breakdown?: Array<{ currency: string; marginPercent: string | null; costLines: { category: keyof typeof labels; amount: string }[] }>;
  totals: Array<{ currency: string; costs: string; revenue: string; contribution: string | null }>;
  entries: Line[]; hasMore: boolean;
};
type TicketProps = { ticketId: string; userName: (id: string) => string };

export function ServiceLedger(props: TicketProps) {
  const tenantId = useAuthStore(s => s.tenantId);
  const userId = useAuthStore(s => s.userId);
  const read = useAuthStore(s => s.hasPermission('tickets:read') && s.hasPermission('billing:read'));
  const write = useAuthStore(s => s.hasPermission('tickets:update') && s.hasPermission('billing:manage'));
  if (!read || !tenantId || !userId) return null;
  return <Ledger key={[tenantId, userId, props.ticketId, write].join('/')} {...props} tenantId={tenantId} userId={userId} write={write} />;
}

function Ledger({ ticketId, userName, tenantId, userId, write }: TicketProps & {
  tenantId: string; userId: string; write: boolean;
}) {
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(false);
  const [reverse, setReverse] = useState<Line | null>(null);
  const [desk, setDesk] = useState(false);
  const [revision, setRevision] = useState(0);
  const key = ['ticket-finance', tenantId, userId, ticketId];
  const url = '/tickets/' + encodeURIComponent(ticketId) + '/service-ledger';
  const ledger = useQuery({
    queryKey: [...key, page], retry: false, enabled: open, gcTime: 0, staleTime: 0, refetchOnMount: 'always',
    queryFn: ({ signal }) => apiClients.tickets.get<Statement>(url, {
      params: { page }, signal, accountWriter: { tenantId, userId },
    }),
  });
  const post = useMutation({
    retry: false,
    mutationFn: async (body: Record<string, string>) => {
      const { serviceCaseRef, ...entry } = body;
      if (serviceCaseRef) {
        entry.sourceLine = 'DESK:' + entry.sourceLine.replace(/^desk:/i, '');
        const grant = await apiClients.tickets.post<{ id: string }>(url + '/authorizations', {
          serviceCaseRef, verified: true, category: entry.category, sourceLine: entry.sourceLine,
          amount: entry.amount, currency: entry.currency,
        }, { accountWriter: { tenantId, userId } });
        if (!grant?.id) throw new Error('No work authorization receipt returned.');
        entry.workAuthorizationId = grant.id;
      }
      const receipt = await apiClients.tickets.post<{ id: string }>(url, entry, { accountWriter: { tenantId, userId } });
      if (!receipt?.id) throw new Error('No posting receipt returned.');
      return receipt;
    },
    onSuccess: async () => {
      setPage(1);
      setReverse(null);
      setDesk(false);
      setRevision(x => x + 1);
      await qc.invalidateQueries({ queryKey: key });
    },
  });
  const status = (post.error as { response?: { status: number } } | null)?.response?.status;
  const uncertain = post.isError && (!status || status === 408 || status >= 500);
  const blocked = post.isPending || uncertain;
  return <section className="mt-4 rounded-xl border bg-surface p-4 text-sm">
    <button type="button" aria-expanded={open} className="font-semibold underline" onClick={() => setOpen(!open)}>
      {open ? 'Hide' : 'Show'} service costs and contribution
    </button>
    {open && <>
      <p className="my-2 text-on-surface-variant">Only posted evidence for this ticket. Contribution subtracts recorded direct costs from recorded service revenue in each currency. Contract profit and overhead are excluded.</p>
      {ledger.isError ? <p role="alert">Ledger unavailable. <button type="button" className="underline" onClick={() => void ledger.refetch()}>Retry</button></p>
        : ledger.isFetching ? <p role="status">Checking entries…</p> : ledger.data && <>
          {ledger.data.totals.length === 0 && <p>No financial evidence posted.</p>}
          {ledger.data.totals.map(total => <p key={total.currency} className="my-2 font-semibold tabular-nums">
            {total.currency} · Revenue {total.revenue} · Costs {total.costs} · Contribution {total.contribution ?? 'Needs both revenue and cost evidence'}
          </p>)}
          {ledger.data.breakdown?.map(row => <div key={row.currency} className="mb-2 tabular-nums">
            {row.marginPercent !== null && <p>{row.currency} · Direct margin {row.marginPercent}%</p>}
            <ul>{row.costLines.map(cost => <li key={cost.category}>{labels[cost.category]} · {row.currency} {cost.amount}</li>)}</ul>
          </div>)}
          {!!ledger.data.bySource?.length && <details className="my-3">
            <summary>Reconcile by work source</summary>
            <p>Desk includes manually verified case references. Missing labor is unknown. Amounts exclude reversed entries.</p>
            {ledger.data.bySource.map(row => <div key={row.source + row.currency} className="my-2 tabular-nums">
              <strong>{row.source === 'DESK' ? 'Desk' : 'CRM'} / {row.currency}</strong>
              <p>Labor {row.labor ?? 'unknown'} · Total direct costs {row.costs} · Revenue {row.revenue}</p>
              <p>Contribution {row.contribution ?? 'unknown'} · Margin {row.marginPercent === null ? 'unknown' : row.marginPercent + '%'}</p>
            </div>)}
          </details>}
          <ul className="divide-y">
            {ledger.data.entries.map(entry => <li className="space-y-1 break-words py-2" key={entry.id}>
              <strong>{entry.reason ? 'Reversal · ' : ''}{labels[entry.category]} · {entry.amount} {entry.currency}</strong>
              <p>{entry.sourceLine} · {userName(entry.actorId)} · {formatDateTime(entry.createdAt)}</p>
              {entry.workAuthorization && <p>Desk case {entry.workAuthorization.serviceCaseRef} · Verified by {userName(entry.workAuthorization.verifiedById)} · {formatDateTime(entry.workAuthorization.verifiedAt)}</p>}
              {entry.reason && <p>{entry.reason}</p>}
              {entry.reversed ? 'Reversed' : write && !entry.reason &&
                <button type="button" disabled={blocked} className="underline" onClick={() => { post.reset(); setReverse(entry); }}>
                  Reverse {entry.sourceLine}
                </button>}
            </li>)}
          </ul>
          <div className="flex gap-4">
            <button type="button" className="underline" disabled={blocked || page === 1} onClick={() => setPage(page - 1)}>Newer entries</button>
            <button type="button" className="underline" disabled={blocked || !ledger.data.hasMore} onClick={() => setPage(page + 1)}>Older entries</button>
          </div>
        </>}
      {write && ledger.data && !ledger.isError && <form key={reverse?.id ?? revision} className="mt-4" onSubmit={event => {
        event.preventDefault();
        if (blocked) return;
        const fields = new FormData(event.currentTarget);
        const body: Record<string, string> = { requestId: crypto.randomUUID() };
        fields.forEach((value, name) => { body[name] = String(value).trim(); });
        if (reverse) body.reversalOfId = reverse.id;
        post.mutate(body);
      }}>
        <fieldset disabled={blocked} className="grid gap-3 [&_input]:block [&_input]:w-full [&_select]:block [&_select]:w-full">
          {reverse ? <>
            <legend>Reverse {reverse.sourceLine} · {reverse.amount} {reverse.currency}</legend>
            <label>Reason for reversal<input name="reason" required minLength={3} maxLength={250} /></label>
            <button type="button" onClick={() => { setReverse(null); post.reset(); }}>Cancel reversal</button>
          </> : <>
            <legend>Record a posted accounting line</legend>
            <label>Category<select name="category" required defaultValue="">
              <option value="" disabled>Select a category</option>
              {Object.entries(labels).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
            </select></label>
            <div className="grid grid-cols-2 gap-2">
              <label>Currency<select name="currency" required defaultValue="">
                <option value="" disabled>Select currency</option>
                {Intl.supportedValuesOf('currency').map(code => <option key={code}>{code}</option>)}
              </select></label>
              <label>Actual amount<input name="amount" required inputMode="decimal" maxLength={20} /></label>
            </div>
            <label>Unique accounting line reference<input name="sourceLine" required minLength={3} maxLength={desk ? 115 : 120} placeholder="GL-2026-418/2" /></label>
            <label><input type="checkbox" checked={desk} onChange={event => setDesk(event.target.checked)} />Linked to a Desk case</label>
            {desk && <>
              <label>Desk organization and case reference<input required name="serviceCaseRef" minLength={3} maxLength={120} placeholder="ORG1/CASE-02" /></label>
              <label><input type="checkbox" required />I verified the case, source line and exact amount. Authorize this entry once.</label>
            </>}
            <p>Use a distinct source line for each entry. Never enter an estimate or use the full invoice amount as recognized revenue.</p>
          </>}
          <button className="justify-self-start rounded-md bg-primary px-3 py-2 text-on-primary" type="submit">
            {reverse ? 'Confirm reversal' : 'Record entry'}
          </button>
        </fieldset>
      </form>}
      {post.isSuccess && <p role="status">Ledger entry confirmed.</p>}
      {post.isError && <p role="alert">{uncertain ? <>Posting unconfirmed.{' '}
        <button type="button" className="underline" onClick={() => post.mutate(post.variables)}>Retry same posting</button>
      </> : post.error.message}</p>}
    </>}
  </section>;
}
