'use client';

import { useState } from 'react';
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
export function ParticipantPicker({value,change}:{value:string;change:(raw:string)=>void}) {
  const canRead=useAuthStore(s=>s.hasPermission('contacts:read'));
  const users=useUsers({isActive:true});
  const staff=(users.data?.data??[]).filter(u=>u.isActive && u.email);
  const groups=new Map<string,string[]>();
  for(const u of staff) for(const role of u.roles??[]) groups.set(role.name,[...(groups.get(role.name)??[]),u.email]);
  const add=(addresses:string[])=>change(participantList([value,...addresses].join(',')).join(', '));
  const recipients=participantList(value);
  return <fieldset className="grid gap-2 text-sm md:col-span-2 md:grid-cols-2">
    <legend className="mb-2 font-semibold">Participants</legend>
    <label>Coworkers<select className={field} value="" onChange={e=>add([e.target.value])}>
      <option value="">Choose a coworker</option>
      {staff.map(u=><option key={u.id} value={u.email}>{memberLabel(u)} · {u.email}</option>)}
    </select></label>
    {groups.size>0 && <label>Role group<select className={field} value="" onChange={e=>add(groups.get(e.target.value)??[])}>
      <option value="">Add visible members with email</option>
      {Array.from(groups,([role,emails])=><option key={role} value={role}>{role} ({emails.length})</option>)}
    </select></label>}
    {users.isError && <button type="button" onClick={()=>void users.refetch()}>Retry coworkers</button>}
    {canRead && <CustomerChoices add={add}/>}
    <label className="md:col-span-2">Attendees ({recipients.length}) · Review or edit email addresses before saving
      <textarea rows={2} className={field} placeholder="Attendees" value={value} onChange={e=>change(e.target.value)}/>
    </label>
    {!validParticipants(recipients) && <p className="md:col-span-2 text-error" role="alert">Enter up to 500 valid addresses separated by commas.</p>}
  </fieldset>;
}
