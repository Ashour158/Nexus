'use client';

import { useContext, useEffect, useState } from 'react';
import { Headphones } from 'lucide-react';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useAuthStore } from '@/stores/auth.store';

type Member = { id:string; firstName:string; lastName:string; email:string; grantId?:string; status:'none'|'pending'|'accepted'|'expired'|'disconnected'|'suspended' };
type Result = { configured?:boolean; members?:Member[]; seats?:number; occupied?:number; status?:string; url?:string };
const endpoint='/api/service-workspace';

export function ServiceWorkspace({manage=false}:{manage?:boolean}) {
  const tenant = useAuthStore(s=>s.tenantId);
  const user = useAuthStore(s=>s.userId);
  const token = useAuthStore(s=>s.accessToken);
  const admin = useAuthStore(s=>s.roles?.includes('SUPER_ADMIN'));
  if(!tenant || !user || (manage && !admin)) return null;
  return <Workspace key={JSON.stringify([tenant,user])} manage={manage} token={token} />;
}

function Workspace({manage,token}:{manage:boolean;token:string|null}) {
  const [data,setData]=useState<Result>();
  const [refresh,reload]=useState(0);
  const [busy,setBusy]=useState(false);
  const [readError,setReadError]=useState(false);
  const [failed,setFailed]=useState(false);
  const ar=useContext(NavigationLocale)==='ar';
  const [filter,setFilter]=useState('');
  useEffect(()=>{
    let current=true;
    const controller=new AbortController();
    const load=async()=>{
      try {
        const r=await fetch(endpoint+(manage?'?agents=1':''),{
          headers:token?{Authorization:'Bearer '+token}:{},cache:'no-store',signal:controller.signal,
        });
        if(!r.ok)throw Error();
        const result=await r.json();
        if(current){setData(result.data);setReadError(false);}
      }catch{if(current){setData(undefined);setReadError(true);}}
    };
    void load();
    const refreshOnFocus=()=>reload(n=>n+1);
    window.addEventListener('focus',refreshOnFocus);
    const timer=setInterval(refreshOnFocus,60000);
    return ()=>{current=false;controller.abort();clearInterval(timer);window.removeEventListener('focus',refreshOnFocus);};
  },[manage,token,refresh]);
  async function act(action:'invite'|'accept'|'revoke',userId?:string,grantId?:string){
    if(busy)return;
    setBusy(true);setFailed(false);
    try{
      const result=await fetch(endpoint,{method:'POST',headers:{...(token?{Authorization:'Bearer '+token}:{}),'Content-Type':'application/json'},
        body:JSON.stringify({action,userId,grantId})});
      if(!result.ok || !(await result.json()).success)throw Error();
    }catch{setFailed(true);}
    finally{setBusy(false);reload(n=>n+1);}
  }
  const error=failed && <p role="alert">{ar?'تحقق من الدعوة والقسم والمقاعد المتاحة.':'Check the invitation, department and available seats.'}</p>;
  if(!manage){
    if(data?.status==='pending')return <div><button className="rail-link" disabled={busy} onClick={()=>void act('accept')}
      title={ar?'قبول دعوة الدعم':'Accept Desk invitation'}><Headphones size={17}/><span className="rail-label">{ar?'قبول دعوة الدعم':'Accept Desk invitation'}</span></button>{error}</div>;
    if(data?.status!=='active'||!data.url?.startsWith('https://'))return null;
    return <a className="rail-link" href={data.url} referrerPolicy="no-referrer" title="Service Desk">
      <Headphones size={17}/><span className="rail-label">{ar?'مكتب الخدمة':'Service Desk'}</span></a>;
  }
  if(readError)return <p role="alert">{ar?'تعذر تحميل فريق الخدمة.':'Could not load Service staff.'} <button onClick={()=>reload(n=>n+1)}>{ar?'إعادة المحاولة':'Retry'}</button></p>;
  if(!data?.configured)return null;
  const members=data.members??[];
  const occupied=data.occupied??members.filter(m=>['accepted','pending','disconnected','suspended'].includes(m.status)).length;
  const full=data.seats!==undefined && occupied>=data.seats;
  const labels=ar?{none:'غير مدعو',pending:'بانتظار القبول',accepted:'مقبول',expired:'منتهي',disconnected:'انقطع الربط',suspended:'تجاوز حد المقاعد'}:
    {none:'Not invited',pending:'Pending',accepted:'Accepted',expired:'Expired',disconnected:'No longer linked',suspended:'Over seat limit'};
  return <section className="rounded-lg border border-outline-variant p-4 space-y-3">
    <h2 className="font-semibold">{ar?'وكلاء الخدمة':'Service Desk agents'} · {occupied} / {data.seats}</h2>
    <p className="text-sm">{ar?'تظهر الدعوة للموظف في القائمة الجانبية لمدة سبعة أيام.':'Only linked, verified Service staff are eligible. Invitations appear in their sidebar for seven days.'}</p>
    {full && <p role="status" className="text-sm">{ar?'لا توجد مقاعد شاغرة. ألغِ دعوة أو صلاحية قبل دعوة موظف آخر.':'All seats are reserved. Revoke an invitation or access to free a seat.'}</p>}
    {members.some(m=>m.status==='disconnected') && <p className="text-sm">{ar?'الحسابات غير المرتبطة لا يمكنها الدخول. ألغِ صلاحياتها لتحرير المقاعد.':'Unlinked staff cannot sign in. Revoke their grants to release reserved seats.'}</p>}
    <input className="border rounded p-2" aria-label={ar?'بحث':'Search Service staff'} placeholder={ar?'بحث':'Search Service staff'} value={filter} onChange={e=>setFilter(e.target.value)}/>
    {error}
    <ul className="max-h-72 overflow-auto divide-y">
      {members.filter(m=>[m.firstName,m.lastName,m.email].join(' ').toLowerCase().includes(filter.trim().toLowerCase())).map(m=>{
        const revoke=m.status!=='none' && m.status!=='expired';
        return <li className="flex items-center gap-3 py-2 flex-wrap" key={m.id}>
          <span className="grow">{m.firstName} {m.lastName} · {m.email}</span><span>{labels[m.status]}</span>
          <button type="button" className="text-primary underline" disabled={busy||(!revoke && full)} onClick={()=>void act(revoke?'revoke':'invite',m.id,revoke?m.grantId:undefined)}>
            {revoke?(ar?'إلغاء الوصول':'Revoke access'):(ar?'دعوة':'Invite agent')}</button></li>;
      })}
    </ul>
  </section>;
}
