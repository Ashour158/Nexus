'use client';

import { useState, useRef } from 'react';
import type { Account } from '@nexus/shared-types';
import { useAccounts, useCreateAccount } from '@/hooks/use-accounts';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import { AccountFormSchema, ContactFormSchema } from '@/lib/customer-input';

export type CustomerKind = 'INDIVIDUAL' | 'ORGANIZATION';
type Props = {
  lookupOnly?: boolean;
  kind: CustomerKind;
  selected: string;
  suggestedName?: string;
  onPick: (row: Account | null) => void;
};
const field = 'mt-1 block w-full rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm';

export function CustomerAccountPicker(props: Props) {
  const read = useAuthStore(s => s.hasPermission('accounts:read'));
  const write = useAuthStore(s => s.hasPermission('accounts:create'));
  if (!read) return <p role="alert">Account lookup requires account read access.</p>;
  return <Choices key={props.kind} {...props} write={write && !props.lookupOnly} />;
}

function Choices({ kind, selected, onPick, suggestedName, write, lookupOnly }: Props & {write:boolean}) {
  const ownerId = useAuthStore(s => s.userId);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const rows = useAccounts({customerKind:kind, search, page, limit:50, sortBy:'name',sortDir:'asc'});
  const create = useCreateAccount();
  const available = rows.isPlaceholderData ? [] : (rows.data?.data ?? []).filter(a =>
    (lookupOnly ? /^[A-Za-z0-9_-]{1,128}$/.test(a.id) : ContactFormSchema.shape.accountId.safeParse(a.id).success) &&
    (a.accountKind ?? 'ORGANIZATION') === kind && a.status !== 'INACTIVE');
  const person = kind === 'INDIVIDUAL';
  async function add() {
    if (!ownerId || !write || lock.current) return;
    const input = AccountFormSchema.safeParse({name:name.trim(),ownerId,accountKind:kind});
    if (!input.success) { setError('Enter a valid name and check your signed-in account.'); return; }
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const matches = await apiClients.accounts.post<{name:string}[]>('/accounts/possible-matches',{name:input.data.name});
      if (matches.length && !window.confirm('A similar customer already exists. Create a separate record?')) return;
      const row = await create.mutateAsync(input.data);
      onPick(row);
      setCreating(false);
    } catch {
      setError('Could not confirm creation. Search for the account before retrying, or use full account setup for required fields.');
    } finally { lock.current = false; setBusy(false); }
  }
  return <fieldset disabled={busy} className="space-y-2 text-sm">
    <legend className="font-medium">{person ? 'Individual customer' : 'Business account'}</legend>
    {selected ? <div className="flex items-center justify-between gap-3">
      <span>{selected}</span>
      <button type="button" className="text-primary underline" onClick={() => onPick(null)}>Change account</button>
    </div> : <>
      <input aria-label="Search customer accounts" className={field} value={search} placeholder="Search by account name"
        onChange={e=>{setSearch(e.target.value); setPage(1);}} />
      <select aria-label="Matching customer accounts" className={field} value="" disabled={rows.isFetching || rows.isError}
        onChange={e=>onPick(available.find(row=>row.id===e.target.value) ?? null)}>
        <option value="">{rows.isFetching ? 'Searching…' : available.length ? 'Select a customer' : 'No matching accounts on this page'}</option>
        {available.map(row=><option key={row.id} value={row.id}>{[row.name,row.city,row.website].filter(Boolean).join(' · ')}</option>)}
      </select>
      {rows.isError && <button type="button" onClick={()=>void rows.refetch()}>Retry account lookup</button>}
      {(page>1 || (rows.data?.totalPages ?? 1)>1) && <div className="flex gap-4">
        <button type="button" disabled={page===1 || rows.isFetching} onClick={()=>setPage(page-1)}>Previous</button>
        <span>Page {page}</span>
        <button type="button" disabled={page >= (rows.data?.totalPages ?? 1) || rows.isFetching} onClick={()=>setPage(page+1)}>Next</button>
      </div>}
      {write && !creating && <button type="button" className="font-medium text-primary" onClick={()=>{
        setCreating(true);setError('');setName(search || suggestedName || '');
      }}>{person ? 'Create individual account' : 'Create business account'}</button>}
      {write && creating && <div className="space-y-2">
        <label>New account name<input className={field} maxLength={200} value={name} onChange={e=>setName(e.target.value)} /></label>
        <p>This saves a separate account immediately, even if you cancel this form.</p>
        <button type="button" disabled={!name.trim()} className="me-4 font-medium text-primary" onClick={()=>void add()}>Save and select</button>
        <button type="button" onClick={()=>setCreating(false)}>Cancel account creation</button>
        {error && <p role="alert">{error}</p>}
      </div>}
    </>}
  </fieldset>;
}
