'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import type { CustomField } from '@/hooks/use-custom-modules';
import { Button } from '@/components/ui/button';

type Groups = { rows: Record<string,unknown>[]; asOf:string };

export function GroupReport({moduleId,fields}:{moduleId:string; fields:CustomField[]}) {
  const { tenantId,userId,permissions,accessToken,hasPermission } = useAuthStore();
  const [field,setField] = useState('');
  const [downloadMessage,setDownloadMessage] = useState('');
  const allowed = hasPermission('analytics:read') && hasPermission('data:read');
  const fetchGroups = async (format:'csv'|'json',signal?:AbortSignal) => {
    const url = '/api/reporting/saved-reports/custom-groups/' + encodeURIComponent(moduleId) + '?' +
      new URLSearchParams({field,format});
    const response = await fetch(url,{ signal,cache:'no-store',redirect:'error',headers:{
      authorization:'Bearer '+accessToken,'x-tenant-id':tenantId ?? '',
    }});
    if(!response.ok) throw Error('Report unavailable. Check your access or reduce the number of groups.');
    return response;
  };
  const query = useQuery<Groups>({
    queryKey:['custom-modules','records','groups',moduleId,field,tenantId,userId,permissions],
    enabled: Boolean(allowed && accessToken && field),retry:false,
    queryFn:async ({signal}) => {
      const body = await (await fetchGroups('json',signal)).json();
      if (!Array.isArray(body.data?.rows)) throw Error('Incomplete report');
      return body.data;
    },
  });
  if (!allowed) return null;
  async function download(){
    try {
      const result=await fetchGroups('csv');
      if (!result.headers.get('content-type')?.includes('text/csv')) throw Error();
      const anchor=document.createElement('a');
      anchor.href=URL.createObjectURL(await result.blob());
      anchor.download='groups.csv';
      anchor.click();
      setTimeout(()=>URL.revokeObjectURL(anchor.href),30000);
      setDownloadMessage('Download started.');
    } catch { setDownloadMessage('Could not export current groups.'); }
  }
  return <details className="mb-4 rounded-lg border border-outline-variant p-3 text-sm">
    <summary className="cursor-pointer font-semibold">Group active records</summary>
    <p className="my-2">Counts cover all active records you can view, across pages and outside the current search.</p>
    <label>Group by{' '}
      <select className="rounded border bg-surface p-2" value={field} onChange={e=>{setField(e.target.value);setDownloadMessage('');}}>
        <option value="">Choose a field</option>
        {fields.filter(f=>f.apiName!=='count' && f.type!=='MULTISELECT').map(f=><option key={f.id} value={f.apiName}>{f.label}</option>)}
      </select>
    </label>
    {field && (query.error ? <p role="alert">{query.error.message}</p> : !query.data ? <p role="status">Loading groups…</p> :
      <div className="mt-3 space-y-2">
        <p>{query.data.rows.length} groups · {new Date(query.data.asOf).toLocaleString()}</p>
        <div className="max-h-60 overflow-auto">
          <table className="w-full text-start"><thead><tr><th className="text-start">{field}</th><th>Count</th></tr></thead>
            <tbody>{query.data.rows.map((row,index)=><tr key={index}>
              <td className="break-words">{String(row[field] ?? 'Empty')}</td><td className="text-center">{String(row.count)}</td>
            </tr>)}</tbody>
          </table>
        </div>
        <Button variant="secondary" disabled={query.isFetching} onClick={()=>void query.refetch()}>Refresh counts</Button>{' '}
        {hasPermission('analytics:export') && <Button onClick={()=>void download()}>Download current CSV</Button>}
        <p role="status">{downloadMessage}</p>
      </div>)}
  </details>;
}
