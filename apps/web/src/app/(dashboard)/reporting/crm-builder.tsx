'use client';

import { useState, type FormEvent } from 'react';
import { useAuthStore } from '@/stores/auth.store';

const sources = {
  deals: ['name','status','amount','currency','probability','expectedCloseDate','actualCloseDate','createdAt'],
  accounts: ['name','type','industry','tier','status','employeeCount','createdAt'],
  leads: ['firstName','lastName','company','source','status','rating','score','country','createdAt'],
  contacts: ['firstName','lastName','jobTitle','createdAt'],
  activities: ['subject','type','status','priority','dueDate','completedAt','duration','createdAt'],
};
type Source = keyof typeof sources;
export const heading = (key:string) => key.replace(/([a-z])([A-Z])/g,'$1 $2').replace(/_/g,' ').replace(/^./,s=>s.toUpperCase());
const input='block w-full rounded border border-outline-variant bg-surface p-2 text-sm';
export function CrmBuilder({onSaved}:{onSaved:(id:string)=>void}) {
  const {accessToken,hasPermission}=useAuthStore();
  const choices=(Object.keys(sources) as Source[]).filter(k=>hasPermission(k+':read'));
  const [source,setSource]=useState<Source>(choices[0]??'deals');
  const fields=sources[source];
  const [columns,setColumns]=useState(fields.slice(0,4));
  const [group,setGroup]=useState('');
  const [field,setField]=useState('');
  const [value,setValue]=useState('');
  const [name,setName]=useState('');
  const [error,fail]=useState('');
  const [saving,busy]=useState(false);
  if(!hasPermission('settings:update')||!choices.length)return null;
  async function save(event:FormEvent) {
    event.preventDefault();
    if(saving||!name.trim()||!choices.includes(source)||(!group&&!columns.length)||(field&&!value.trim()))return;
    busy(true);fail('');
    try {
      const response=await fetch('/api/reporting/saved-reports',{method:'POST',cache:'no-store',
        headers:{'Content-Type':'application/json',...(accessToken?{Authorization:'Bearer '+accessToken}:{})},
        body:JSON.stringify({name:name.trim(),objectType:source,columns:group?[group,'count']:columns,
          groupBy:group||undefined,filters:field?[{field,operator:'contains',value:value.trim()}]:[],
          sortBy:group?'count':'createdAt',sortDir:'desc',isShared:false})});
      if(!response.ok)throw Error();
      const id=(await response.json()).data?.id;
      if(!id)throw Error();
      onSaved(id);
    }catch{fail('Could not save this report. Check your access and try again.');}
    finally{busy(false);}
  }
  return <details className="my-3 rounded border border-outline-variant p-3 text-sm">
    <summary className="cursor-pointer font-semibold text-primary">New CRM report</summary>
    <form onSubmit={save}>
      <fieldset disabled={saving} className="mt-3 space-y-3">
        <label className="block">Report name<input required maxLength={120} className={input} value={name} onChange={e=>setName(e.target.value)}/></label>
        <label className="block">Source<select className={input} value={source} onChange={e=>{
          const next=e.target.value as Source; setSource(next);setGroup('');setField('');setValue('');setColumns(sources[next].slice(0,4));
        }}>{choices.map(k=><option key={k} value={k}>{heading(k)}</option>)}</select></label>
        <label className="block">Count all matching records by<select className={input} value={group} onChange={e=>setGroup(e.target.value)}>
          <option value="">Show individual records</option>{fields.map(k=><option key={k} value={k}>{heading(k)}</option>)}
        </select></label>
        {!group&&<fieldset><legend>Columns</legend>{fields.map(k=><label className="block py-1" key={k}>
          <input type="checkbox" checked={columns.includes(k)} onChange={e=>setColumns(e.target.checked?[...columns,k]:columns.filter(c=>c!==k))}/> {heading(k)}
        </label>)}</fieldset>}
        <label className="block">Filter field<select className={input} value={field} onChange={e=>{setField(e.target.value);setValue('')}}>
          <option value="">All records</option>{fields.map(k=><option key={k} value={k}>{heading(k)}</option>)}
        </select></label>
        {field&&<label className="block">Contains<input required maxLength={160} className={input} value={value} onChange={e=>setValue(e.target.value)}/></label>}
        <p>Private to you. Filters apply before grouping across all accessible records.</p>
        <button disabled={!name.trim()||(!group&&!columns.length)||!!field&&!value.trim()} className="rounded bg-primary px-3 py-2 text-on-primary disabled:opacity-50">{saving?'Saving…':'Save and run'}</button>
        {error&&<p role="alert">{error}</p>}
      </fieldset>
    </form>
  </details>;
}

export function ExportReport({id}:{id:string}){
  const {hasPermission,accessToken}=useAuthStore();
  const [message,show]=useState('');
  const [busy,setBusy]=useState(false);
  if(!hasPermission('analytics:export'))return null;
  async function download(format:'csv'|'xlsx'){
    setBusy(true);show('');
    try{
      const res=await fetch('/api/reporting/saved-reports/'+encodeURIComponent(id)+'/export?format='+format,{
        headers:accessToken?{Authorization:'Bearer '+accessToken}:{},cache:'no-store'});
      if(res.status===422){show('Narrow the report to 2,000 rows or fewer before exporting.');return;}
      if(!res.ok)throw Error();
      const file=await res.blob();
      if(!file.size||!file.type.startsWith(format==='csv'?'text/csv':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'))throw Error();
      const url=URL.createObjectURL(file);
      const link=document.createElement('a');link.href=url;link.download='report.'+format;link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch{show('Report download failed. Check your access and try again.');}
    finally{setBusy(false);}
  }
  return <div className="my-3 flex flex-wrap items-center gap-3 text-sm">
    <span>Export full saved report</span>
    {(['csv','xlsx'] as const).map(f=><button key={f} className="rounded border px-3 py-1 font-medium text-primary" disabled={busy} onClick={()=>download(f)}>{f.toUpperCase()}</button>)}
    {message&&<span role="alert">{message}</span>}
  </div>;
}
