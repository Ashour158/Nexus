'use client';
import { useState } from 'react';
import { BASE_URLS } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

export function DownloadDocument({id,filename,label,className='underline'}:{
  id:string; filename:string; label?:string; className?:string;
}) {
  const token=useAuthStore(s=>s.accessToken);
  const [busy,wait]=useState(false);
  const [error,fail]=useState('');
  async function download() {
    if (busy) return;
    if (!token) return fail('Sign in again to download this file.');
    wait(true);fail('');
    try {
      const res=await fetch(BASE_URLS.storage+'/files/'+encodeURIComponent(id)+'/content',{
        headers:{Authorization:'Bearer '+token},cache:'no-store',redirect:'error',
      });
      if (res.status===401 || res.status===403) return fail('You no longer have access to this document.');
      if (!res.ok || !res.headers.get('content-type')?.startsWith('application/octet-stream')) {
        return fail('File unavailable. Refresh the record and try again.');
      }
      const url=URL.createObjectURL(await res.blob());
      const anchor=document.createElement('a');
      anchor.href=url;
      anchor.download=filename.replace(/[\\/]/g,'_');
      anchor.click();
      setTimeout(()=>URL.revokeObjectURL(url),30000);
    } catch {fail('Could not download the file. Check your connection and retry.');}
    finally {wait(false);}
  }
  return <><button type="button" className={className} disabled={busy} onClick={download}>{busy?'Downloading…':label??filename}</button>
    {error && <span role="alert" className="block text-xs text-error">{error}</span>}</>;
}
