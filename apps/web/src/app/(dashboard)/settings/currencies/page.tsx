'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import { notify } from '@/lib/toast';

type Currency = {
  id: string;
  code: string;
  name: string;
  symbol: string;
  isBase: boolean;
  isActive: boolean;
  decimalPlaces: number;
};

export default function CurrenciesPage(): JSX.Element {
  const token = useAuthStore((s) => s.accessToken);
  const qc = useQueryClient();
  const [form, setForm] = useState({
    code: 'USD',
    name: 'US Dollar',
    symbol: '$',
    decimalPlaces: 2,
    isBase: false,
  });

  const list = useQuery({
    queryKey: ['finance-currencies'],
    queryFn: async () => {
      const res = await fetch('/api/finance/currencies', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json();
      return (json.data ?? []) as Currency[];
    },
  });

  const create = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/finance/currencies', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(form),
      });
      return res.json();
    },
    onSuccess: (json) => {
      if (json.success) {
        notify.success('Currency created');
        qc.invalidateQueries({ queryKey: ['finance-currencies'] });
      } else {
        notify.error('Create failed', json.error);
      }
    },
  });

  const toggleBase = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/finance/currencies/${id}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isBase: true }),
      });
      return res.json();
    },
    onSuccess: (json) => {
      if (json.success) {
        notify.success('Base currency updated');
        qc.invalidateQueries({ queryKey: ['finance-currencies'] });
      }
    },
  });

  return (
    <main className="space-y-4 p-6">
      <h1 className="text-2xl font-semibold">Currencies</h1>

      <section className="rounded-lg border bg-surface p-4">
        <div className="grid gap-2 md:grid-cols-5">
          <input
            value={form.code}
            onChange={(e) => setForm((s) => ({ ...s, code: e.target.value.toUpperCase() }))}
            className="rounded border px-3 py-2 text-sm"
            placeholder="Code"
          />
          <input
            value={form.name}
            onChange={(e) => setForm((s) => ({ ...s, name: e.target.value }))}
            className="rounded border px-3 py-2 text-sm"
            placeholder="Name"
          />
          <input
            value={form.symbol}
            onChange={(e) => setForm((s) => ({ ...s, symbol: e.target.value }))}
            className="rounded border px-3 py-2 text-sm"
            placeholder="Symbol"
          />
          <input
            type="number"
            value={form.decimalPlaces}
            onChange={(e) =>
              setForm((s) => ({ ...s, decimalPlaces: Number(e.target.value || 2) }))
            }
            className="rounded border px-3 py-2 text-sm"
            placeholder="Decimals"
          />
          <button
            onClick={() => create.mutate()}
            className="rounded bg-primary px-3 py-2 text-sm font-medium text-white"
          >
            Add Currency
          </button>
        </div>
      </section>

      <section className="rounded-lg border bg-surface p-2">
        <table className="w-full text-sm">
          <thead className="text-start text-xs uppercase text-on-surface-variant">
            <tr>
              <th className="px-3 py-2">Code</th>
              <th className="px-3 py-2">Name</th>
              <th className="px-3 py-2">Symbol</th>
              <th className="px-3 py-2">Decimals</th>
              <th className="px-3 py-2">Base</th>
              <th className="px-3 py-2">Action</th>
            </tr>
          </thead>
          <tbody>
            {(list.data ?? []).map((c) => (
              <tr key={c.id} className="border-t">
                <td className="px-3 py-2">{c.code}</td>
                <td className="px-3 py-2">{c.name}</td>
                <td className="px-3 py-2">{c.symbol}</td>
                <td className="px-3 py-2">{c.decimalPlaces}</td>
                <td className="px-3 py-2">{c.isBase ? 'Yes' : 'No'}</td>
                <td className="px-3 py-2">
                  {!c.isBase ? (
                    <button
                      onClick={() => toggleBase.mutate(c.id)}
                      className="rounded border px-2 py-1 text-xs"
                    >
                      Set base
                    </button>
                  ) : (
                    <span className="text-xs text-success">Default</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <ExchangeRates currencies={list.data ?? []} />
    </main>
  );
}


type Rate = {id:string;fromCurrency:string;toCurrency:string;rate:number;effectiveFrom:string;effectiveTo?:string};
function ExchangeRates({currencies}:{currencies:Currency[]}) {
  const canEdit = useAuthStore(s=>s.hasPermission('settings:update'));
  const base = currencies.find(c=>c.isBase)?.code;
  const options = currencies.filter(c=>c.isActive && c.code!==base);
  const [source,setSource] = useState('');
  const [rate,setRate] = useState('');
  const rates = useQuery({queryKey:['finance-exchange-rates'],queryFn:()=>apiClients.finance.get<Rate[]>('/exchange-rates')});
  const save = useMutation({mutationFn:()=>apiClients.finance.post('/exchange-rates',{fromCurrency:source,toCurrency:base,rate:Number(rate)}),
    onSuccess:()=>{setRate('');void rates.refetch();notify.success('Exchange rate recorded');}});
  return <section className="mt-6 border-t pt-4">
    <h2 className="text-lg font-semibold">Exchange rates</h2>
    {!base || !options.length ? <p>Add a base currency and another active currency first.</p> :
      canEdit && <form className="my-4 flex flex-wrap items-center gap-3" onSubmit={event=>{event.preventDefault();save.mutate();}}>
        <span>1</span><select required aria-label="From currency" value={source} onChange={e=>setSource(e.target.value)}>
          <option value="">Currency</option>{options.map(c=><option key={c.code}>{c.code}</option>)}</select>
        <span>=</span><input className="rounded border p-2" aria-label="Exchange rate" type="number" min="0.00000001" step="any" required value={rate} onChange={e=>setRate(e.target.value)}/>
        <span>{base}</span><button className="rounded bg-primary px-3 py-2 text-on-primary" disabled={save.isPending || !source || !(Number(rate)>0)}>Record rate</button>
      </form>}
    <p className="my-2 text-sm">New rates take effect now. Earlier entries remain in the rate history.</p>
    {rates.isError ? <p role="alert">Unable to read exchange rates.</p> : rates.isLoading ? <p>Loading rates…</p> : !rates.data?.length ? <p>No rates recorded.</p> :
      <ul>{rates.data.map(r=><li key={r.id}>1 {r.fromCurrency} = {String(r.rate)} {r.toCurrency} · {new Date(r.effectiveFrom).toLocaleString()}</li>)}</ul>}
  </section>;
}
