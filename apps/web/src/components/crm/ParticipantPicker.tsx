'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useUsers } from '@/hooks/use-users';
import { useContacts } from '@/hooks/use-contacts';
import { memberLabel } from '@/lib/member-label';
import { useAuthStore } from '@/stores/auth.store';

export const participantList = (raw:string) =>
  [...new Set(raw.split(/[,;\n]/).map(s=>s.trim().toLowerCase()).filter(Boolean))];

export function validParticipants(emails:string[]) {
  return emails.length<=500 && emails.every(s=>s.length<=320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
}

function CustomerChoices({add}:{add:(emails:string[])=>void}) {
  const [search,setSearch]=useState('');
  const [page,setPage]=useState(1);
  const contacts=useContacts({search,page,limit:50});
  return <>
    <label>Find contacts<input className={field} value={search} onChange={e=>{setSearch(e.target.value);setPage(1)}}/></label>
    <label>Invite a contact<select className={field} value="" disabled={contacts.isFetching || contacts.isError} onChange={e=>add([e.target.value])}>
      <option value="">Choose a contact</option>
      {contacts.data?.data.filter(c=>c.email && c.isActive!==false).map(c=><option key={c.id} value={c.email!}>{c.firstName} {c.lastName} · {c.email}</option>)}
    </select></label>
    {contacts.isError && <button type="button" onClick={()=>void contacts.refetch()}>Retry contacts</button>}
    {(page>1 || (contacts.data?.totalPages??0)>1) && <div className="flex gap-4">
      <button type="button" disabled={page===1} onClick={()=>setPage(page-1)}>Previous contacts</button>
      <button type="button" disabled={page>=(contacts.data?.totalPages??1)} onClick={()=>setPage(page+1)}>More contacts</button>
    </div>}
  </>;
}
const field='mt-1 block w-full rounded border border-outline-variant bg-surface p-2 text-sm';
export function ParticipantPicker({value,change,onBusy}:{value:string;change:(raw:string)=>void;onBusy?:(busy:boolean)=>void}) {
  const canRead=useAuthStore(s=>s.hasPermission('contacts:read'));
  const tenant=useAuthStore(s=>s.tenantId);
  const viewer=useAuthStore(s=>s.userId);
  const users=useUsers({isActive:true,forMeeting:true});
  const staff=(users.data?.data??[]).filter(u=>u.isActive);
  const groups=useQuery({
    queryKey:['meeting-groups',tenant,viewer],
    queryFn:({signal})=>apiClients.auth.get<Array<{id:string;name:string}>>('/me/meeting-groups',{signal}),
  });
  const [pending,setPending]=useState(false);
  const [problem,setProblem]=useState('');
  const current=useRef(0);
  useEffect(()=>()=>{ current.current++; onBusy?.(false); },[onBusy,tenant,viewer]);
  const add=(addresses:string[])=>change(participantList([value,...addresses].join(',')).join(', '));
  const recipients=participantList(value);
  async function select(kind:'person'|'group',id:string) {
    if(!id || pending)return;
    const request=++current.current;
    setPending(true);
    onBusy?.(true);
    setProblem('');
    try {
      const list=await apiClients.auth.post<string[]>('/me/meeting-recipients',{kind,id});
      if(request!==current.current)return;
      if(!list.length || !validParticipants(list))throw new Error();
      add(list);
    } catch {
      if(request===current.current)setProblem('Could not add attendees. Check for active, verified staff or choose a smaller group.');
    } finally {
      if(request===current.current){setPending(false);onBusy?.(false);}
    }
  }
  return <fieldset disabled={pending} className="grid gap-2 text-sm md:col-span-2 md:grid-cols-2">
    <legend className="mb-2 font-semibold">Participants</legend>
    <label>Coworkers<select className={field} value="" onChange={e=>void select('person',e.target.value)}>
      <option value="">Choose a coworker</option>
      {staff.map(u=><option key={u.id} value={u.id}>{memberLabel(u)}</option>)}
    </select></label>
    {!!groups.data?.length && <label>Role group<select className={field} value="" onChange={e=>void select('group',e.target.value)}>
      <option value="">Add active members with verified email</option>
      {groups.data.map(role=><option key={role.id} value={role.id}>{role.name}</option>)}
    </select></label>}
    {pending && <span role="status">Adding attendees…</span>}
    {problem && <span role="alert">{problem}</span>}
    {groups.isError && <button type="button" onClick={()=>void groups.refetch()}>Retry groups</button>}
    {users.isError && <button type="button" onClick={()=>void users.refetch()}>Retry coworkers</button>}
    {canRead && <CustomerChoices add={add}/>}
    <label className="md:col-span-2">Attendees ({recipients.length}) · Review or edit email addresses before saving
      <textarea rows={2} className={field} placeholder="Attendees" value={value} onChange={e=>change(e.target.value)}/>
    </label>
    {!validParticipants(recipients) && <p className="md:col-span-2 text-error" role="alert">Enter up to 500 valid addresses separated by commas.</p>}
  </fieldset>;
}
