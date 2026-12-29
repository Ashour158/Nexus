'use client';

import { useContext, useEffect, useState } from 'react';
import Link from 'next/link';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useAuthStore } from '@/stores/auth.store';

type Progress = {
  period:string; asOf:string; baseCurrency:string|null; quotaCurrency:string|null;
  actual:number|null; quota:number|null; attainment:number|null; weighted:number|null; openPipeline:number|null;
};
const periods=['this_month','this_quarter','this_year'] as const;
export function PersonalProgress(){
  const token=useAuthStore(s=>s.accessToken);
  const tenant=useAuthStore(s=>s.tenantId);
  const user=useAuthStore(s=>s.userId);
  const permissions=useAuthStore(s=>s.permissions);
  return user && tenant ? <Summary key={JSON.stringify([tenant,user,permissions])} token={token}/> : null;
}

function Summary({token}:{token:string|null}) {
  const ar=useContext(NavigationLocale)==='ar';
  const [index,select]=useState(0);
  const [revision,retry]=useState(0);
  const [summary,show]=useState<{index:number;data:Progress|null}>();
  const period=periods[index];
  useEffect(()=>{
    const ctrl=new AbortController();
    show(undefined);
    void fetch('/api/planning/personal-progress?periodKey='+period,{signal:ctrl.signal,cache:'no-store',headers:token?{Authorization:'Bearer '+token}:{}})
      .then(async r=>{
        if(!r.ok)throw Error();
        const {data}=await r.json();
        if(!data?.period || !data.asOf)throw Error();
        if(!ctrl.signal.aborted)show({index,data});
      }).catch(()=>{if(!ctrl.signal.aborted)show({index,data:null});});
    return ()=>ctrl.abort();
  },[period,index,token,revision]);
  const data=summary?.index===index?summary.data:undefined;
  const money=(amount:number|null,currency=data?.baseCurrency)=>amount!=null && Number.isFinite(amount) && currency && /^[A-Z]{3}$/.test(currency)
    ? new Intl.NumberFormat(ar?'ar-EG':'en',{style:'currency',currency}).format(amount) : '—';
  const remaining=data?.actual!=null && data.quota!=null && data.attainment!=null && data.baseCurrency===data.quotaCurrency
    ? Math.max(0,data.quota-data.actual) : null;
  return <section className="mt-5 rounded-lg border border-outline-variant bg-surface p-5" aria-label={ar?'هدفي':'My quota'}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-lg font-semibold">{ar?'تقدمي في المبيعات':'My sales progress'}</h2>
      <div className="flex gap-1 rounded-md bg-surface-container-low p-1">
        {(ar?['الشهر','الربع','السنة']:['Month','Quarter','Year']).map((title,i)=>
          <button type="button" key={i} aria-pressed={index===i} className="rounded px-3 py-1.5 text-sm aria-pressed:bg-primary aria-pressed:text-on-primary" onClick={()=>select(i)}>{title}</button>)}
      </div>
    </div>
    {data===undefined?<p role="status">{ar?'جارٍ التحميل…':'Loading progress…'}</p>:data===null?
      <p role="status">{ar?'تعذر تحميل التقدم.':'Sales progress unavailable.'} <button className="underline" onClick={()=>retry(v=>v+1)}>{ar?'إعادة المحاولة':'Retry'}</button></p>:<>
      <dl className="my-5 grid grid-cols-2 gap-4 md:grid-cols-4">
        {[[ar?'المبيعات المحققة':'Closed won',money(data.actual)],[ar?'الهدف':'Target',money(data.quota,data.quotaCurrency)],
          [ar?'المتبقي':'Remaining',money(remaining)],[ar?'القيمة المرجحة':'Weighted pipeline',money(data.weighted)]].map(([name,value])=>
          <div key={name} className="min-w-0"><dt className="text-sm text-on-surface-variant">{name}</dt>
            <dd className="break-words text-xl font-semibold tabular-nums"><bdi>{value}</bdi></dd></div>)}
      </dl>
      {data.attainment!=null && remaining!=null?<div className="flex items-center gap-3">
        <progress className="h-2 w-full accent-primary" max={100} value={Math.max(0,Math.min(data.attainment,100))} aria-label={ar?'نسبة الإنجاز':'Quota attainment'}/>
        <strong>{data.attainment}%</strong></div>:
        <p>{data.quota==null?(ar?'لم يحدد هدف لهذه الفترة.':'No target assigned for this period.'):(ar?'تحقق من العملات وبيانات الصفقات.':'Check currencies and deal coverage before comparing totals.')}</p>}
      <div className="mt-3 flex flex-wrap justify-between gap-2 text-sm">
        <span>{ar?'فعلي حتى':'Live through'} {data.asOf.slice(0,10)} · {data.period}</span>
        <Link href="/forecast" className="text-primary underline">{ar?'عرض التوقعات':'View forecast'}</Link>
      </div>
    </>}
  </section>;
}
