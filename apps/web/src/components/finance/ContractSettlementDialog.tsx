'use client';

import { useState, type FormEvent } from 'react';
import { Decimal } from 'decimal.js';
import Link from 'next/link';
import { RenewalSupport } from './renewal-support';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useProducts } from '@/hooks/use-products';
import { useDeals } from '@/hooks/use-deals';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';

export interface RenewalContract {
  id: string; accountId: string; name: string; currency: string;
  startDate: string | null; endDate: string | null;
  autoRenew: boolean; annualUpliftPct: string; renewalNoticeDays: number; renewalDealId: string | null;
}
type Proration = { charge: string; remainingDays: number; billingPeriodDays: number };
type Quote = { id: string; quoteNumber: string };
const selectStyle = 'h-10 w-full rounded-lg border border-outline-variant bg-surface px-2 text-sm text-on-surface';
const labelStyle = 'block space-y-1 text-xs font-medium text-on-surface-variant';
const contractPath = (contract: RenewalContract) => '/contracts/' + encodeURIComponent(contract.id);

function RenewalTerms({ contract }: { contract: RenewalContract }) {
  const qc = useQueryClient();
  const canQuote = useAuthStore(s => s.hasPermission('quotes:create'));
  const [search, setSearch] = useState('');
  const deals = useDeals({ accountId: contract.accountId, search, limit: 100 });
  const choices = deals.data?.data.filter(d => d.accountId === contract.accountId) ?? [];
  const [dealId, setDealId] = useState(contract.renewalDealId ?? '');
  const [days, setDays] = useState(String(contract.renewalNoticeDays));
  const [rate, setRate] = useState(String(contract.annualUpliftPct));
  const [automatic, setAutomatic] = useState(contract.autoRenew);
  const current = dealId === contract.renewalDealId && /^\d+(?:\.\d+)?$/.test(rate) &&
    new Decimal(contract.annualUpliftPct).eq(rate) &&
    contract.autoRenew === automatic && String(contract.renewalNoticeDays) === days;

  const save = useMutation({
    mutationFn: () => apiClients.finance.patch(contractPath(contract) + '/renewal-terms', {
      dealId, annualUpliftPct: rate, renewalNoticeDays: Number(days), autoRenew: automatic,
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['contracts'] }),
  });
  const generate = useMutation({
    mutationFn: () => apiClients.finance.post<Quote>(contractPath(contract) + '/renewal-quote', {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['quotes'] }),
  });
  return (
    <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (dealId && !save.isPending) save.mutate(); }}>
      <RenewalSupport contract={contract} />
      <label className={labelStyle}>
        <span>Find a deal for this account</span>
        <Input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search by deal name" />
      </label>
      <label className={labelStyle}>
        <span>Renewal deal</span>
        <select required className={selectStyle} value={dealId} onChange={e => setDealId(e.target.value)}>
          <option value="">{deals.isFetching ? 'Loading deals…' : 'Choose a deal'}</option>
          {dealId && !choices.some(d => d.id === dealId) && <option value={dealId}>Selected deal · {dealId}</option>}
          {choices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </label>
      {deals.isError && <p role="alert" className="text-error">Could not load deals. <button type="button" className="underline" onClick={() => void deals.refetch()}>Try again</button></p>}
      {deals.isSuccess && !choices.length && <p className="text-on-surface-variant">No matching deals for this account.</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={labelStyle}>
          <span>Notice period (days)</span>
          <Input type="number" required min="0" max="3650" value={days} onChange={e => setDays(e.target.value)} />
        </label>
        <label className={labelStyle}>
          <span>Annual uplift (%)</span>
          <Input type="text" inputMode="decimal" required pattern="[0-9]{1,3}([.][0-9]{1,4})?" value={rate} onChange={e => setRate(e.target.value)} />
        </label>
      </div>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={automatic} onChange={e => setAutomatic(e.target.checked)} />
        Automatically draft a quote when the notice period starts
      </label>
      <p className="text-xs text-on-surface-variant">
        Drafts require review before sending. Changing the terms won’t update an existing quote.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" isLoading={save.isPending} disabled={!dealId || generate.isPending || current}>Save terms</Button>
        {canQuote && (
          <Button variant="secondary" isLoading={generate.isPending} disabled={!current || !dealId || save.isPending}
            onClick={() => generate.mutate()}>Get renewal quote</Button>
        )}
      </div>
      {save.isSuccess && current && <p role="status">Renewal terms saved.</p>}
      {generate.data && <Link className="block text-primary underline" href={'/quotes/' + generate.data.id}>Review {generate.data.quoteNumber}</Link>}
      {save.error && <p role="alert" className="text-error">{save.error.message}</p>}
      {generate.error && <p role="alert" className="text-error">{generate.error.message}</p>}
    </form>
  );
}

function Amendment({ contract }: { contract: RenewalContract }) {
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const products = useProducts({ isActive: true, search, limit: 100 });
  const choices = products.data?.data.filter(p => p.currency === contract.currency && p.isActive !== false) ?? [];
  const [id, setId] = useState('');
  const [price, setPrice] = useState('');
  const selected = choices.find(p => p.id === id);
  const apply = useMutation({
    mutationFn: (body: Record<string, unknown>) => apiClients.finance.post<Proration>(contractPath(contract) + '/co-term', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!selected || apply.isPending) return;
    const form = new FormData(e.currentTarget);
    apply.mutate({
      productId: selected.id, planName: selected.name, unitPrice: price, quantity: Number(form.get('quantity')),
      billingPeriod: form.get('period'),
      billingPeriodStart: new Date(String(form.get('start'))).toISOString(),
      effectiveDate: new Date(String(form.get('effective'))).toISOString(),
    });
  }
  if (!contract.startDate || !contract.endDate) return <p>Set the contract dates before adding a subscription.</p>;
  if (apply.data) {
    return <div className="space-y-3">
      <p role="status">Subscription updated. Prorated charge for {apply.data.remainingDays} of {apply.data.billingPeriodDays} days
        {' '}<strong>{contract.currency} {apply.data.charge}</strong>.</p>
      <Button variant="secondary" onClick={() => { setId(''); setPrice(''); apply.reset(); }}>Add another product</Button>
    </div>;
  }
  const start = contract.startDate.slice(0, 10);
  const end = contract.endDate.slice(0, 10);
  return (
    <form className="space-y-3" onSubmit={submit}>
      <label className={labelStyle}>
        <span>Find a product in {contract.currency}</span>
        <Input type="search" placeholder="Search by name or SKU" value={search}
          onChange={e => { setSearch(e.target.value); setId(''); setPrice(''); }} />
      </label>
      <label className={labelStyle}>
        <span>Product</span>
        <select required className={selectStyle} value={id} onChange={e => {
          setId(e.target.value);
          setPrice(choices.find(p => p.id === e.target.value)?.listPrice ?? '');
        }}>
          <option value="">{products.isFetching ? 'Loading products…' : 'Choose an active product'}</option>
          {choices.map(p => <option value={p.id} key={p.id}>{p.name} · {p.sku}</option>)}
        </select>
      </label>
      {products.isError && <p role="alert" className="text-error">Could not load products. <button type="button" className="underline" onClick={() => void products.refetch()}>Try again</button></p>}
      {products.isSuccess && !choices.length && <p>No active products found in {contract.currency}.</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={labelStyle}><span>New total quantity</span><Input name="quantity" type="number" required min="1" defaultValue="1" /></label>
        <label className={labelStyle}><span>Unit price per period</span><Input required inputMode="decimal" pattern={['KWD','BHD','OMR'].includes(contract.currency) ? '[0-9]+([.][0-9]{1,3})?' : '[0-9]+([.][0-9]{1,2}0?)?'} value={price} onChange={e => setPrice(e.target.value)} /></label>
        <label className={labelStyle}><span>Period starts</span><Input name="start" type="date" required min={start} max={end} defaultValue={start} /></label>
        <label className={labelStyle}><span>Change takes effect</span><Input name="effective" type="date" required min={start} max={end} /></label>
      </div>
      <label className={labelStyle}>
        <span>Billing period</span>
        <select className={selectStyle} name="period">
          <option value="ANNUAL">Annual</option><option value="QUARTERLY">Quarterly</option><option value="MONTHLY">Monthly</option>
        </select>
      </label>
      <p className="text-xs text-on-surface-variant">
        Only the increase is prorated, through the day before {end} (UTC). This updates the subscription immediately.
      </p>
      <Button type="submit" isLoading={apply.isPending} disabled={!selected}>Apply subscription change</Button>
      {apply.error && <p role="alert" className="text-error">{apply.error.message}</p>}
    </form>
  );
}

export function ContractSettlementDialog({ contract }: { contract: RenewalContract }) {
  const canEdit = useAuthStore(s => s.hasPermission('contracts:update'));
  const [open, setOpen] = useState(false);
  const [amend, setAmend] = useState(false);
  if (!canEdit) return null;
  return (
    <>
      <Button variant="secondary" size="sm" onClick={() => { setAmend(false); setOpen(true); }}>Manage renewal</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="space-y-4 text-start text-sm text-on-surface">
          <DialogHeader>
            <DialogTitle className="pe-6">{contract.name}</DialogTitle>
            <DialogDescription>
              {contract.endDate ? 'Contract ends ' + contract.endDate.slice(0, 10) : 'This contract has no expiry date.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant={amend ? 'ghost' : 'secondary'} aria-pressed={!amend} onClick={() => setAmend(false)}>Renewal terms</Button>
            <Button size="sm" variant={amend ? 'secondary' : 'ghost'} aria-pressed={amend} onClick={() => setAmend(true)}>Add or upgrade product</Button>
          </div>
          {amend ? <Amendment contract={contract} /> : <RenewalTerms contract={contract} />}
        </DialogContent>
      </Dialog>
    </>
  );
}
