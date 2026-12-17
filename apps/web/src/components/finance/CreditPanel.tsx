'use client';

import { useState, type FormEvent } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

const root = '/invoices/credit';
const input = 'mt-1 block h-9 w-full rounded-md border border-outline-variant bg-surface px-2 text-sm text-on-surface';
type Profile = {
  holdStatus: string; creditLimit: string | null; currency: string; maxOverdueDays: number | null;
  overrideUntil: string | null; updatedAt: string;
};
type Hold = {
  id: string; accountId: string; entityType: string; entityId: string; reason: string; status: string;
  approvalRequestId: string | null; createdAt: string; requestedBy: string | null; resolutionNote: string | null;
  exposureSnapshot: { currency: string; projectedExposure?: string; creditLimit?: string; requestedAmount?: string;
    openArBalance?: string; pendingOrdersBalance?: string; maxOverdueDaysObserved?: number };
};

export function CreditPanel({ initialAccountId = '' }: { initialAccountId?: string }) {
  const canRead = useAuthStore(s => s.hasPermission('invoices:read'));
  const manage = useAuthStore(s => s.hasPermission('invoices:update') && s.hasPermission('billing:credit'));
  const tenant = useAuthStore(s => s.tenantId);
  if (!canRead) return null;
  return <CreditDesk key={tenant + ':' + initialAccountId} initial={initialAccountId} manage={manage} />;
}

function CreditDesk({ initial, manage }: { initial: string; manage: boolean }) {
  const [account, select] = useState(initial);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('OPEN');
  const [page, setPage] = useState(1);
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const canSearch = useAuthStore(s => s.hasPermission('accounts:read'));
  const cache = useQueryClient();
  const key = ['credit', tenant];
  const accounts = useQuery({
    queryKey: [...key, 'accounts', search],
    enabled: canSearch && search.trim().length >= 2,
    queryFn: () => apiClients.accounts.get<{ data: { id: string; name: string }[] }>('/accounts', {
      params: { search: search.trim(), limit: 8 },
    }),
  });
  const url = root + '/profiles/' + encodeURIComponent(account);
  const profile = useQuery({
    queryKey: [...key, 'profile', account], enabled: !!account,
    queryFn: () => apiClients.finance.get<Profile | null>(url),
  });
  const holds = useQuery({
    queryKey: [...key, 'holds', account, status, page],
    queryFn: () => apiClients.finance.get<Hold[]>(root + '/holds', {
      params: { status: status || undefined, accountId: account || undefined, page, limit: 10 },
    }),
  });
  const command = useMutation({
    mutationFn: (request: { path: string; body: Record<string, unknown>; put?: boolean }) => request.put
      ? apiClients.finance.put(request.path, request.body)
      : apiClients.finance.post(request.path, request.body),
    onSuccess: async () => { await cache.invalidateQueries({ queryKey: key }); },
  });
  function choose(id: string) {
    select(id); setSearch(''); setPage(1); command.reset();
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const days = fields.get('days');
    command.mutate({ path: url, put: true, body: {
      currency: String(fields.get('currency')).toUpperCase(),
      creditLimit: fields.get('limit') || null,
      maxOverdueDays: days ? Number(days) : null,
      holdStatus: fields.get('policy') || undefined,
    } });
  }
  const p = profile.data;
  return <section aria-label="Customer credit" className="space-y-4 rounded-xl border border-outline-variant bg-surface p-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-base font-semibold">Credit and holds</h2>
      <Button size="sm" variant="outline" onClick={() => void cache.invalidateQueries({ queryKey: key })}>Refresh credit</Button>
    </div>
    <div className="flex flex-wrap items-end gap-3">
      <label className="min-w-48 flex-1">Customer account
        <input className={input} placeholder={canSearch ? 'Search companies or enter an account ID' : 'Account ID'}
          value={search} onChange={e => setSearch(e.target.value)} />
      </label>
      <Button variant="outline" disabled={!search.trim() || command.isPending} onClick={() => choose(search.trim())}>Open by ID</Button>
      {account && <Button variant="ghost" disabled={command.isPending} onClick={() => choose('')}>All accounts</Button>}
    </div>
    {!!accounts.data?.data.length && search.trim().length >= 2 &&
      <ul className="divide-y divide-outline-variant rounded border border-outline-variant">
        {accounts.data.data.map(a => <li key={a.id}><button className="w-full p-2 text-left hover:bg-surface-container"
          disabled={command.isPending} onClick={() => choose(a.id)}>{a.name} · {a.id}</button></li>)}
      </ul>}
    {account && <div className="space-y-3 rounded-lg bg-surface-container-low p-3">
      <h3 className="break-words font-medium">Account {account} {p && ' · ' + p.holdStatus}</h3>
      {profile.isLoading ? <p>Loading credit profile…</p>
        : profile.isError ? <p role="alert">Credit profile unavailable. Refresh to retry.</p>
        : <>
          {!p && <p>No finance policy saved. The CRM credit limit may apply.</p>}
          {p?.overrideUntil && new Date(p.overrideUntil) > new Date() &&
            <p>Override until {new Date(p.overrideUntil).toLocaleString()}. Saving a policy cancels this override.</p>}
          {manage ? <form key={p?.updatedAt ?? account} onSubmit={save} className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-5">
            <label>Currency<input className={input} name="currency" required pattern="[A-Za-z]{3}" maxLength={3}
              placeholder="EGP" defaultValue={p?.currency ?? ''}/></label>
            <label>Credit limit<input className={input} name="limit" inputMode="decimal" pattern="[0-9]{1,18}([.][0-9]{1,3})?"
              placeholder="No limit" defaultValue={p?.creditLimit ?? ''} /></label>
            <label>Max overdue days<input className={input} name="days" type="number" min={0} max={36500}
              placeholder="No threshold" defaultValue={p?.maxOverdueDays ?? ''} /></label>
            <label>Credit status<select className={input} name="policy" defaultValue={p?.holdStatus === 'HOLD' ? '' : p?.holdStatus ?? 'ACTIVE'}>
              {p?.holdStatus === 'HOLD' && <option value="">On hold</option>}
              <option value="ACTIVE">Active</option><option value="WATCH">Watch</option><option value="BLOCKED">Blocked</option>
            </select></label>
            <Button type="submit" disabled={command.isPending}>Save policy</Button>
          </form> : p && <p>Limit {p.currency} {p.creditLimit ?? 'unlimited'} · Max overdue days {p.maxOverdueDays ?? 'unlimited'}</p>}
        </>}
    </div>}
    <div className="flex items-center justify-between gap-3">
      <h3 className="font-medium">Credit holds</h3>
      <select aria-label="Filter credit holds" className="rounded-md border border-outline-variant bg-surface p-2"
        value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}>
        <option value="OPEN">Open</option><option value="APPROVED_OVERRIDE">Overrides</option>
        <option value="REJECTED">Rejected</option><option value="RELEASED">Released</option><option value="">All decisions</option>
      </select>
    </div>
    {command.isError && <p role="alert" className="text-error">Change not saved. Check your permissions, approval and expiry, then retry.</p>}
    {command.isSuccess && <p role="status" className="text-primary">Credit record updated.</p>}
    {holds.isLoading ? <p>Loading holds…</p> : holds.isError ? <p role="alert">Holds unavailable. Refresh to retry.</p>
      : !holds.data?.length ? <p>No matching holds.</p>
      : holds.data.map(hold => <HoldRow key={hold.id} hold={hold} manage={manage} requester={user === hold.requestedBy}
          busy={command.isPending} select={() => choose(hold.accountId)}
          submit={(action, body) => command.mutate({ path: root + '/holds/' + encodeURIComponent(hold.id) + '/' + action, body })} />)}
    {(page > 1 || holds.data?.length === 10) && <div className="flex items-center justify-end gap-3">
      <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
      {page}<Button size="sm" variant="outline" disabled={holds.data?.length !== 10} onClick={() => setPage(page + 1)}>Next</Button>
    </div>}
  </section>;
}

function HoldRow({ hold, busy, manage, requester, select, submit }: {
  hold: Hold; busy: boolean; manage: boolean; requester: boolean; select: () => void;
  submit: (action: string, body: Record<string, unknown>) => void;
}) {
  const s = hold.exposureSnapshot;
  const [decision, change] = useState('');
  const money = (value?: string | null) => value == null ? '—' : s.currency + ' ' + value;
  function resolve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const until = fields.get('until');
    submit('resolve', { action: decision, reason: fields.get('reason'), ...(until ? { overrideUntil: new Date(String(until)).toISOString() } : {}) });
  }
  return <article className="space-y-3 border-t border-outline-variant pt-3">
    <div className="flex flex-wrap justify-between gap-2">
      <button className="break-all font-medium text-primary hover:underline" onClick={select} disabled={busy}>
        {hold.accountId}
      </button>
      <span className="text-xs text-on-surface-variant">{hold.entityType} · {new Date(hold.createdAt).toLocaleDateString()} · {hold.status}</span>
    </div>
    <p>{hold.reason.replaceAll('_', ' ')} · Requested {money(s.requestedAmount)}</p>
    {s.projectedExposure && <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
      {Object.entries({ 'Open AR': money(s.openArBalance), 'Unbilled orders': money(s.pendingOrdersBalance),
        'Projected exposure': money(s.projectedExposure), 'Credit limit': money(s.creditLimit),
        'Days overdue': s.maxOverdueDaysObserved ?? '—' }).map(([label, value]) =>
        <div key={label}><dt className="text-on-surface-variant">{label}</dt><dd className="mt-1 font-medium tabular-nums">{value}</dd></div>)}
    </dl>}
    {hold.status === 'OPEN' ? <>
      <div className="flex flex-wrap items-center gap-3">
        <span>{hold.approvalRequestId ? 'Approval ' + hold.approvalRequestId : 'Awaiting approval dispatch'}</span>
        {manage && !hold.approvalRequestId && <Button variant="outline" size="sm" disabled={busy} onClick={() => submit('dispatch', {})}>Retry dispatch</Button>}
      </div>
      {manage && (requester ? <p>Another finance manager must review your request.</p> :
        <form onSubmit={resolve} className="flex flex-wrap items-end gap-2">
          <label>Decision<select required className={input} value={decision} onChange={e => change(e.target.value)}>
            <option value="">Select a decision</option><option value="RELEASED">Release and recheck</option>
            <option value="APPROVED_OVERRIDE">Temporary override</option><option value="REJECTED">Reject and block account</option>
          </select></label>
          {decision === 'APPROVED_OVERRIDE' && <label>Expires within 30 days<input required className={input} type="datetime-local" name="until" /></label>}
          <label className="min-w-40 flex-1">Reason<input required className={input} maxLength={1000} name="reason" /></label>
          <Button type="submit" size="sm" disabled={busy || !decision}>Record decision</Button>
        </form>)}
    </> : <p>{hold.resolutionNote}</p>}
  </article>;
}
