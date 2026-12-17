'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useInvoice } from '@/hooks/use-invoices';
import { useAuthStore } from '@/stores/auth.store';
import { CreditPanel } from '@/components/finance/CreditPanel';

const api = apiClients.finance;
const card = 'rounded-lg border border-outline-variant bg-surface p-5 space-y-4';
const action = 'rounded-md border border-outline-variant px-3 py-2 text-sm font-semibold text-primary hover:bg-surface-container disabled:opacity-50';
const fields = 'flex flex-wrap items-end gap-3';
type Instrument = { id: string; status: string; amount: string; reference?: string; chequeNumber?: string;
  bankName?: string; maturityDate?: string; submittedBy?: string; attachment?: { fileName: string; storageKey: string } };
type State = { proofs: Instrument[]; cheques: Instrument[]; netPayableAmount: string; pendingChequeAmount: string; outstandingAmount: string };
type Rule = { id: string; active: boolean; ratePercent: string; legalEntityId?: string; category?: string; taxClassification?: string };

function Field({ label, name, type = 'text', optional = false }: {
  label: string; name: string; type?: string; optional?: boolean;
}) {
  return <label className="grid min-w-0 flex-1 gap-1 text-sm sm:min-w-36">{label}
    <input className="min-w-0 rounded border border-outline-variant bg-surface p-2" type={type}
      required={!optional} name={name} inputMode={['amount', 'ratePercent'].includes(name) ? 'decimal' : undefined} />
  </label>;
}

function Entry({ children, submit, label, busy }: {
  children: ReactNode; submit: (input: Record<string, string>) => Promise<void>; label: string; busy: boolean;
}) {
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(Array.from(new FormData(form), ([key, value]) => [key, String(value).trim()]).filter(([,v]) => v));
    try { await submit(data); form.reset(); } catch { /* Keep input for retry. */ }
  }
  return <form onSubmit={save} className={fields}>
    {children}<button className={action} disabled={busy}>{label}</button>
  </form>;
}

export default function SettlementPage() {
  const params = useSearchParams();
  const id = params?.get('invoiceId') ?? '';
  const { userId, tenantId, hasPermission } = useAuthStore();
  const canRead = hasPermission('invoices:read');
  const canReview = hasPermission('invoices:update');
  const configure = hasPermission('settings:update');
  const [active, setActive] = useState(id ? 'Receipts' : 'Credit holds');
  const cache = useQueryClient();
  const invoice = useInvoice(canRead ? id : '');
  const path = '/invoices/' + encodeURIComponent(id);
  const settlement = useQuery({
    queryKey: ['invoices', 'settlement', tenantId, userId, id], enabled: canRead && !!id,
    queryFn: () => api.get<State>(path + '/settlement'),
  });
  const rules = useQuery({
    queryKey: ['invoices', 'withholding', tenantId], enabled: canRead && active === 'Withholding',
    queryFn: () => api.get<Rule[]>('/invoices/withholding-rules'),
  });
  const change = useMutation({
    mutationFn: ({ url, data, patch }: { url: string; data: unknown; patch?: boolean }) =>
      patch ? api.patch(url, data) : api.post(url, data),
    onSuccess: async () => { await cache.invalidateQueries({ queryKey: ['invoices'] }); },
  });
  async function submit(url: string, data: unknown, patch = false) {
    await change.mutateAsync({ url, data, patch });
  }
  if (!canRead) return <p role="alert">Invoice access is required.</p>;
  const bill = invoice.data;
  const state = settlement.data;
  const busy = change.isPending;
  const currency = bill?.currency;
  const collectible = bill && ['SENT','OVERDUE','PARTIAL'].includes(bill.status);
  const error = change.error as { response?: { data?: { error?: { message?: string } } } } | null;
  return <main className="mx-auto max-w-6xl space-y-5 p-4 text-on-surface md:p-7">
    <Link className="text-sm text-primary underline" href={id ? path : '/invoices'}>{bill?.invoiceNumber ?? 'Invoices'}</Link>
    <h1 className="text-2xl font-semibold">Credit &amp; settlement</h1>
    <nav className="flex flex-wrap gap-2 border-b border-outline-variant" aria-label="Settlement views">
      {[...(id ? ['Receipts'] : []), 'Credit holds', 'Withholding'].map(tab =>
        <button key={tab} aria-current={active === tab ? 'page' : undefined}
          className={'border-b-2 px-3 py-2 text-sm ' + (active === tab ? 'border-primary font-bold text-primary' : 'border-transparent')}
          onClick={() => { setActive(tab); change.reset(); }} disabled={busy}>{tab}</button>)}
    </nav>
    {change.isError && <p role="alert" className="text-error">{error?.response?.data?.error?.message ?? 'Could not confirm the change. Check the record before retrying.'}</p>}
    {change.isSuccess && <p role="status" className="text-primary">Saved</p>}
    {active === 'Credit holds' && <CreditPanel initialAccountId={bill?.accountId ?? params?.get('accountId') ?? undefined} />}
    {active === 'Withholding' && <section className={card}>
      <h2 className="font-semibold">Withholding rules</h2>
      {configure && <>
        <p className="text-sm">Leave a scope blank to include all values. Rules apply to new invoices.</p>
        <Entry busy={busy} label="Add rule" submit={data => submit('/invoices/withholding-rules', data)}>
          <Field name="legalEntityId" label="Legal entity ID" optional />
          <Field name="taxClassification" label="Tax classification" optional />
          <Field name="category" label="Category" optional />
          <Field name="ratePercent" label="Rate (%)" />
        </Entry>
      </>}
      {rules.isError ? <button className={action} onClick={() => void rules.refetch()}>Retry loading rules</button>
        : rules.isPending ? <p>Loading rules…</p> : !rules.data.length ? <p>No rules configured.</p> :
          rules.data.map(rule => <div key={rule.id} className={fields}>
            <strong>{rule.ratePercent}%</strong> {rule.legalEntityId ?? 'All entities'} · {rule.taxClassification ?? 'All classes'} · {rule.category ?? 'All categories'}
            <span>{rule.active ? 'Active' : 'Inactive'}</span>
            {configure && <button className={action} disabled={busy} onClick={() => void submit('/invoices/withholding-rules/' + rule.id, { active: !rule.active }, true).catch(() => {})}>{rule.active ? 'Disable' : 'Enable'}</button>}
          </div>)}
    </section>}
    {active === 'Receipts' && (invoice.isError || settlement.isError ?
      <button className={action} onClick={() => { void invoice.refetch(); void settlement.refetch(); }}>Retry loading settlement</button>
      : !bill || !state ? <p>Loading settlement…</p> : <>
        <dl className="grid gap-4 sm:grid-cols-3">
          {[['Net payable',state.netPayableAmount],['Pending cheques', state.pendingChequeAmount],['Available to collect',state.outstandingAmount]].map(([key,value]) =>
            <div key={key} className={card}><dt className="text-sm">{key}</dt><dd className="font-semibold tabular-nums">{currency} {value}</dd></div>)}
        </dl>
        <section className={card}>
          <h2 className="font-semibold">Bank transfer proofs</h2>
          {collectible && <Entry busy={busy} label="Submit proof" submit={({ reference, amount, storageKey, fileName }) =>
            submit(path + '/proofs', { amount, currency, reference, attachment: { fileName, storageKey } })}>
            <Field name="amount" label={'Amount (' + currency + ')'} /><Field name="reference" label="Transfer reference" />
            <Field name="storageKey" label="Stored document key" /><Field name="fileName" label="File name" />
          </Entry>}
          {!state.proofs.length && <p className="text-sm">No proofs submitted.</p>}
          {state.proofs.map(p => <article className={card} key={p.id}>
            <strong>{currency} {p.amount} · {p.reference}</strong>
            <p className="break-all text-sm">{p.attachment?.fileName} · {p.attachment?.storageKey} · {p.status.replaceAll('_',' ')}</p>
            {canReview && p.status === 'PENDING_FINANCE_VERIFICATION' && (userId === p.submittedBy ? <p>Another reviewer must verify this proof.</p> :
              <Entry busy={busy} label="Save review" submit={data => submit(path + '/proofs/' + p.id + '/review', data)}>
                <select className={action} aria-label="Review decision" name="decision" defaultValue="" required>
                  <option value="" disabled>Choose outcome</option><option value="VERIFY">Verify and collect</option><option value="REJECT">Reject</option>
                </select>
                <Field name="reason" label="Reason for rejection" optional />
              </Entry>)}
          </article>)}
        </section>
        <section className={card}>
          <h2 className="font-semibold">Post-dated cheques</h2>
          {canReview && collectible && <Entry busy={busy} label="Receive cheque" submit={data => submit(path + '/cheques', {...data, currency})}>
            <Field name="amount" label={'Amount (' + currency + ')'}/><Field name="chequeNumber" label="Cheque number" />
            <Field name="bankName" label="Bank" /><Field name="drawerName" label="Drawer" />
            <Field name="issueDate" label="Issued" type="date" /><Field name="maturityDate" label="Maturity" type="date" />
          </Entry>}
          {!state.cheques.length && <p className="text-sm">No cheques received.</p>}
          {state.cheques.map(c => <article className={card} key={c.id}>
            <strong>{currency} {c.amount} · {c.bankName} · {c.chequeNumber}</strong>
            <p className="text-sm">Due {c.maturityDate?.slice(0,10)} · {c.status}</p>
            {canReview && ['RECEIVED','DEPOSITED'].includes(c.status) &&
              <Entry busy={busy} label="Update cheque" submit={data => submit(path + '/cheques/' + c.id + '/transition', data)}>
                <select name="status" aria-label="Cheque action" className={action} defaultValue="" required>
                  <option value="" disabled>Choose action</option>
                  {c.status === 'RECEIVED' ? <option value="DEPOSITED">Deposit</option> :
                    <><option value="CLEARED">Clear and collect</option><option value="BOUNCED">Bounce and hold credit</option></>}
                  <option value="REPLACED">Replace</option>
                </select>
                <Field name="reason" label="Bounce or replacement reason" optional />
              </Entry>}
          </article>)}
        </section>
      </>)}
  </main>;
}
