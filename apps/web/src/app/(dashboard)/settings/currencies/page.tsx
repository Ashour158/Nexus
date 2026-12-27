'use client';

import Link from 'next/link';
import { currencies } from '@/lib/profile-options';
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
  const tenant = useAuthStore(s => s.tenantId);
  const canRead = useAuthStore(s => s.hasPermission('settings:read'));
  const canEdit = useAuthStore(s => s.hasPermission('settings:update'));
  const [failure,setFailure] = useState('');
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const list = useQuery({
    queryKey: ['finance-currencies',tenant],
    queryFn: () => apiClients.finance.get<Currency[]>('/currencies'),
    enabled: canRead && Boolean(tenant),
    retry: false,
  });
  const base = list.data?.find(c => c.isBase && c.isActive);
  const save = useMutation({
    mutationFn: async (input: {code:string;id?:string}) => {
      const selected = input.code;
      const initial = !base;
      const saved = input.id
        ? await apiClients.finance.patch<Currency>('/currencies/'+input.id,{isBase:true,expectedBase:base?.code ?? null})
        : await apiClients.finance.post<Currency>('/currencies',{
            code:selected,name:new Intl.DisplayNames(['en'],{type:'currency'}).of(selected) ?? selected,
            symbol:selected,isBase:initial,initialBaseOnly:initial,isActive:true,
            decimalPlaces:new Intl.NumberFormat('en',{style:'currency',currency:selected}).resolvedOptions().maximumFractionDigits,
          });
      const result = await list.refetch();
      if (result.isError || !result.data?.some(c=>c.id===saved.id && c.code===selected && (!(input.id || initial) || (c.isBase && c.isActive)))) {
        throw new Error('The saved currency could not be verified. Refresh before trying again.');
      }
    },
    onMutate:()=>setFailure(''),
    onSuccess:()=>{
      setCode('');
      void qc.invalidateQueries({queryKey:['setup-forecast-currency',tenant]});
      void qc.invalidateQueries({queryKey:['finance-currencies',tenant]});
      notify.success('Currency settings verified');
    },
    onError:()=>{
      setFailure('Could not confirm this change. Refresh and check the active base before trying again.');
      void qc.invalidateQueries({queryKey:['setup-forecast-currency',tenant]});
    },
  });
  if (!canRead) return <p role="alert">Ask a workspace administrator to review currency settings.</p>;
  return (
    <div className="space-y-4 p-6">
      <h1 className="text-2xl font-semibold">Currencies</h1>

      <p>Forecasts use one active reporting currency. Existing quotes and invoices keep their original currencies.</p>
      {failure && <p role="alert">{failure} <button className="underline" onClick={async()=>{
        if (!(await list.refetch()).isError) setFailure('');
      }}>Refresh settings</button></p>}
      {list.isError ? <p role="alert">Could not load currencies. {base && 'Last verified base: '+base.code+'. '}
        <button className="underline" onClick={()=>void list.refetch()}>Retry</button></p>
        : !list.data ? <p>Checking currencies…</p> : <>
      <p role="status">{base ? 'Active reporting currency · '+base.code : 'Choose a base currency to unlock forecasting.'}
        {base && <> <Link className="underline" href="/forecast">Open forecast</Link></>}</p>
      {canEdit && <form className="flex flex-wrap items-end gap-3" onSubmit={e=>{
        e.preventDefault();
        if (code && !failure) save.mutate({code});
      }}>
        <label>{base ? 'Additional currency' : 'Reporting currency'}
          <select required value={code} onChange={e=>setCode(e.target.value)} className="ml-2 rounded border p-2">
            <option value="">Select currency</option>
            {currencies.filter(c=>!list.data.some(row=>row.code===c.value)).map(c=>
              <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        </label>
        <button disabled={!code || !!failure || list.isFetching || save.isPending} className="rounded bg-primary px-3 py-2 text-on-primary">
          {base ? 'Add currency' : 'Set first base currency'}
        </button>
      </form>}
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
                  {!c.isBase && canEdit && c.isActive ? (
                    <button
                      disabled={!!failure || save.isPending || list.isFetching} onClick={() => save.mutate({id:c.id,code:c.code})}
                      className="rounded border px-2 py-1 text-xs"
                    >
                      Set base
                    </button>
                  ) : (
                    <span className="text-xs text-success">{c.isBase ? 'Default' : !c.isActive ? 'Inactive' : '—'}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <ExchangeRates key={base?.code} currencies={list.data} />
      </>}
    </div>
  );
}


type Rate = {id:string;fromCurrency:string;toCurrency:string;rate:number;effectiveFrom:string;effectiveTo?:string};
function ExchangeRates({currencies}:{currencies:Currency[]}) {
  const canEdit = useAuthStore(s=>s.hasPermission('settings:update'));
  const tenant = useAuthStore(s=>s.tenantId);
  const base = currencies.find(c=>c.isBase && c.isActive)?.code;
  const options = currencies.filter(c=>c.isActive && c.code!==base);
  const [source,setSource] = useState('');
  const [rate,setRate] = useState('');
  const rates = useQuery({queryKey:['finance-exchange-rates',tenant],queryFn:()=>apiClients.finance.get<Rate[]>('/exchange-rates')});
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
    {save.isError && <p role="alert">Rate save could not be confirmed. Refresh the rate history before retrying.</p>}
    {rates.isError ? <p role="alert">Unable to read exchange rates.</p> : rates.isLoading ? <p>Loading rates…</p> : !rates.data?.length ? <p>No rates recorded.</p> :
      <ul>{rates.data.map(r=><li key={r.id}>1 {r.fromCurrency} = {String(r.rate)} {r.toCurrency} · {new Date(r.effectiveFrom).toLocaleString()}</li>)}</ul>}
  </section>;
}
