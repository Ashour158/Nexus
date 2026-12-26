'use client';

import { useContext, useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuthStore } from '@/stores/auth.store';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { formatCurrency } from '@/lib/format';

type Draft = { id?: string; name: string; accountId?: string; amount?: number | string | null; currency?: string; stageId?: string };
type Match = {recordId: string; display: {name?: string; amount?: string; currency?: string; stage?: string}};

export function DealDuplicateWarning(draft: Draft) {
  const token = useAuthStore(s => s.accessToken);
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const allowed = useAuthStore(s => s.hasPermission('deals:read'));
  const ar = useContext(NavigationLocale) === 'ar';
  const body = JSON.stringify({ module:'deal', recordData:draft });
  const key = JSON.stringify([user,tenant,body]);
  const [result,setResult] = useState<{key:string; matches:Match[]; failed?:boolean; truncated?:boolean}>();
  const enabled = allowed && !!tenant && !!user && !!draft.name?.trim();
  useEffect(() => {
    setResult(undefined);
    if (!enabled) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/crm/duplicates/check', {
          method:'POST', body, signal:controller.signal, cache:'no-store',
          headers:{'Content-Type':'application/json','x-tenant-id':tenant!, ...(token && {Authorization:'Bearer '+token})},
        });
        const json = await res.json();
        if (!res.ok || !Array.isArray(json.data?.matches)) throw Error('Unavailable');
        if (!controller.signal.aborted) setResult({key,matches:json.data.matches,truncated:json.data.truncated});
      } catch {
        if (!controller.signal.aborted) setResult({key,matches:[],failed:true});
      }
    },400);
    return () => { clearTimeout(timer); controller.abort(); };
  },[body,enabled,key,tenant,token]);
  if (!enabled || result?.key !== key) return null;
  if (result.failed) return <p role="status">{ar ? 'تعذر التحقق من التكرار.' : 'Duplicate check unavailable. Review existing deals before saving.'}</p>;
  if (!result.matches.length && !result.truncated) return null;
  return <aside role="status" className="rounded border border-warning/30 p-3 text-sm">
    {result.matches.length > 0 && <strong>{ar ? 'صفقات مشابهة' : 'Possible duplicate deals'} ({result.matches.length})</strong>}
    <ul className="max-h-40 overflow-auto">{result.matches.map(({recordId,display}) =>
      <li key={recordId} className="py-1">
        <Link target="_blank" rel="noopener noreferrer" className="underline" href={'/deals/'+encodeURIComponent(recordId)}>
          {display.name || (ar ? 'عرض الصفقة' : 'Review deal')}
        </Link>
        {display.amount != null && display.currency && <> · <bdi>{formatCurrency(display.amount,display.currency,ar?'ar':'en-US')}</bdi></>}
        {display.stage && <> · {display.stage}</>}
      </li>)}</ul>
    {result.truncated && <p>{ar ? 'تم فحص أحدث ٢٠٠٠ صفقة فقط.' : 'Only the most recent 2,000 candidates were checked.'}</p>}
  </aside>;
}
