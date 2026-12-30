'use client';

import {useEffect,useState,type FormEvent} from 'react';
import {useAuthStore} from '@/stores/auth.store';

type Report={id:string;ownerId?:string;isShared?:boolean;objectType?:string};
type Schedule={id:string;recipients:string[];cron:string;format:string;isActive:boolean;nextRunAt:string;lastRunAt:string|null;deliveryStatus?:string;lastError:string|null};
const presets=[
  ['0 8 * * 1','Every Monday at 08:00 UTC'],
  ['0 8 * * 1-5','Weekdays at 08:00 UTC'],
  ['0 8 * * *','Every day at 08:00 UTC'],
  ['0 8 1 * *','First day of each month at 08:00 UTC'],
];
const field='mt-1 block w-full rounded border border-outline-variant bg-surface p-2';
const time=(iso:string)=>new Date(iso).toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'short',timeZone:'UTC'})+' UTC';

export function SavedDelivery({report}:{report:Report}){
  const {userId,hasPermission}=useAuthStore();
  const [open,setOpen]=useState(false);
  if(userId!==report.ownerId||!userId||report.objectType?.startsWith('custom:')||
    !hasPermission('settings:read')||!hasPermission('settings:update'))return null;
  return <section aria-label="Scheduled delivery" className="my-3 rounded border border-outline-variant p-3 text-sm">
    <button aria-expanded={open} onClick={()=>setOpen(!open)} className="font-medium text-primary">{open?'Hide delivery settings':'Schedule email delivery'}</button>
    {open&&<Manager report={report}/>}
  </section>;
}

function Manager({report}:{report:Report}){
  const {accessToken,email,hasPermission}=useAuthStore();
  const [recipients,setRecipients]=useState(email??'');
  const [cron,setCron]=useState(presets[0][0]);
  const [format,setFormat]=useState('xlsx');
  const [rows,setRows]=useState<Schedule[]>();
  const [error,setError]=useState('');
  const [revision,refresh]=useState(0);
  const [busy,setBusy]=useState(false);
  const [confirm,setConfirm]=useState('');
  const canCreate=hasPermission('analytics:read')&&hasPermission('analytics:export');
  const base='/api/reporting/saved-reports/';
  const url=base+encodeURIComponent(report.id)+'/schedules';
  useEffect(()=>{
    const ctrl=new AbortController();
    setError('');setRows(undefined);
    fetch(url,{headers:accessToken?{Authorization:'Bearer '+accessToken}:{},cache:'no-store',signal:ctrl.signal})
      .then(async res=>{
        if(!res.ok)throw Error();
        const {data}=await res.json();
        if(!Array.isArray(data))throw Error();
        if(!ctrl.signal.aborted)setRows(data);
      }).catch(()=>{if(!ctrl.signal.aborted)setError('Could not load delivery settings.');});
    return ()=>ctrl.abort();
  },[url,accessToken,revision]);

  async function change(id?:string){
    if(busy)return;
    setBusy(true);setError('');
    try{
      const res=await fetch(id?base+'schedules/'+encodeURIComponent(id):url,{
        method:id?'DELETE':'POST',cache:'no-store',headers:{...(accessToken?{Authorization:'Bearer '+accessToken}:{}),'Content-Type':'application/json'},
        ...(!id&&{body:JSON.stringify({cronExpr:cron,format,recipients:recipients.split(',').map(v=>v.trim()).filter(Boolean)})}),
      });
      if(res.status===422){setError('Check that each recipient has verified their work email and has access to the report and exports.');return;}
      if(!res.ok)throw Error();
      setConfirm('');refresh(v=>v+1);
    }catch{setError('Unable to confirm the change. Refresh the list before trying again.');}
    finally{setBusy(false);}
  }
  return <div className="mt-3 space-y-3">
    <p>Emails contain a sign-in link. Recipients see current records under their current access. {report.isShared?'Choose verified workspace users.':'Only your verified work email can receive this private report.'}</p>
    {error&&<p role="alert">{error} <button className="underline" onClick={()=>refresh(v=>v+1)}>Refresh</button></p>}
    {!rows&&!error&&<p role="status">Loading schedules…</p>}
    {rows&&<ul className="divide-y">{rows.map(s=><li key={s.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
      <div className="min-w-0 break-words">
        <strong>{presets.find(([key])=>key===s.cron)?.[1]??'Custom schedule'} · {s.format.toUpperCase()}</strong>
        <p>{s.recipients.join(', ')}</p>
        <p>{s.isActive&&s.nextRunAt?'Next run '+time(s.nextRunAt):'Paused'}</p>
        {s.lastError?<p role="alert">{s.lastError}</p>:s.lastRunAt&&<p>Last queued {time(s.lastRunAt)}{s.deliveryStatus && <span className="block font-medium">{s.deliveryStatus}</span>}</p>}
      </div>
      {confirm===s.id?<div className="flex gap-2"><button disabled={busy} onClick={()=>change(s.id)}>Confirm removal</button><button onClick={()=>setConfirm('')}>Keep</button></div>:
        <button className="text-primary underline" disabled={busy} onClick={()=>setConfirm(s.id)}>Remove</button>}
    </li>)}</ul>}
    {canCreate&&rows&&<form onSubmit={(e:FormEvent)=>{e.preventDefault();void change()}}>
      <fieldset disabled={busy} className="grid items-end gap-2 lg:grid-cols-[2fr_2fr_1fr_auto]">
        <label>Frequency<select className={field} value={cron} onChange={e=>setCron(e.target.value)}>{presets.map(([k,label])=><option key={k} value={k}>{label}</option>)}</select></label>
        <label>{report.isShared?'Recipient emails':'Your work email'}<input required type="email" multiple={report.isShared} value={recipients} onChange={e=>setRecipients(e.target.value)} className={field}/></label>
        <label>Preferred file<select className={field} value={format} onChange={e=>setFormat(e.target.value)}><option value="xlsx">Excel</option><option value="csv">CSV</option></select></label>
        <button className="rounded bg-primary px-3 py-2 text-on-primary">{busy?'Saving…':'Add schedule'}</button>
      </fieldset>
    </form>}
    {!canCreate&&<p>Scheduling requires analytics and export access.</p>}
  </div>;
}
