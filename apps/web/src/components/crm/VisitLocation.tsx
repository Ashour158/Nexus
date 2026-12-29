'use client';

import { useState } from 'react';
import { useUpdateActivity } from '@/hooks/use-activities';

export function VisitLocation({value,change,disabled,label}:{value:string;change:(value:string)=>void;disabled?:boolean;label:string}) {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState(false);
  function capture(){
    if (!navigator.geolocation) {setError(true);return;}
    setBusy(true);
    navigator.geolocation.getCurrentPosition(p=>{
      change([p.coords.latitude.toFixed(5),p.coords.longitude.toFixed(5)].join(', ')+' ±'+Math.round(p.coords.accuracy)+' m');
      setBusy(false); setError(false);
    },()=>{setError(true);setBusy(false);},{maximumAge:0,timeout:12000});
  }
  return <div className="space-y-1 text-sm">
    <label>{label}<input maxLength={350} value={value} placeholder="Enter a site or address" disabled={busy||disabled}
      className="block w-full rounded border border-outline-variant bg-surface p-2" onChange={e=>change(e.target.value)}/></label>
    <button type="button" className="font-medium text-primary" disabled={busy||disabled} onClick={capture}>
      {busy?'Locating…':'Use my current location'}</button>
    <p className="text-xs">Optional GPS. The location you save is visible to people with activity access.</p>
    {error && <p role="status">Location unavailable. Enter the site manually.</p>}
  </div>;
}

export function VisitCheckIn({id,updatedAt,details}:{id:string;updatedAt:string;details:Record<string,unknown>}) {
  const [location,setLocation]=useState('');
  const [open,setOpen]=useState(false);
  const edit=useUpdateActivity();
  if (!open) return <button type="button" className="text-sm text-primary" onClick={()=>setOpen(true)}>Check in</button>;
  return <div className="space-y-2">
    <VisitLocation label="Check-in location" value={location} change={setLocation} disabled={edit.isPending}/>
    <button type="button" className="me-4 text-sm font-medium text-primary disabled:opacity-50" disabled={!location.trim()||edit.isPending}
      onClick={()=>edit.mutate({id,updatedAt,data:{status:'IN_PROGRESS',customFields:{...details,
        visitStart:new Date().toISOString(),visitArrival:location.trim()}}},{onSuccess:()=>setOpen(false)})}>Confirm check-in</button>
    <button type="button" disabled={edit.isPending} onClick={()=>setOpen(false)}>Cancel</button>
    {edit.isError && <p role="alert">Check-in not confirmed. Reload the visit before retrying.</p>}
  </div>;
}
