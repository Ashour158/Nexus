'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { moduleKeys, type CustomField, type CustomRecord } from '@/hooks/use-custom-modules';
import { apiClients } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

type Result = { id:string; status:string; before?:unknown; after?:unknown; updatedAt?:string };

export function RecordCorrections({moduleId,rows,fields,clear}:{
  moduleId:string; rows:CustomRecord[]; fields:CustomField[]; clear:()=>void;
}) {
  const [field,setField] = useState('');
  const [value,setValue] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [results,setResults] = useState<Result[]>([]);
  const qc = useQueryClient();
  const allowed = fields.filter(f => !f.unique && ['TEXT','NUMBER','BOOLEAN','DATE','DATETIME','PICKLIST'].includes(f.type)
    && !/^(?:currency|currencyCode|ownerId|status|consent|emailOptOut|doNotContact)$/i.test(f.apiName));
  const ready = results.filter(row => row.status === 'ready');
  const pending = results.filter(row => ['conflict','unavailable','unconfirmed'].includes(row.status));
  const selected = allowed.find(f => f.apiName === field);

  async function submit(preview:boolean) {
    const targets = preview ? results.length ? pending : rows : ready;
    setBusy(true);
    setError('');
    try {
      const changes = await apiClients.customModules.post<Result[]>('/custom-modules/' + moduleId + '/records/correct', {
        field, value, preview,
        rows:targets.map(item => ({ id:item.id, updatedAt:item.updatedAt ?? rows.find(row => row.id === item.id)?.updatedAt })),
      });
      setResults(prior => [...prior.filter(item => !targets.some(target => target.id === item.id)), ...changes]);
      if (!preview) await qc.invalidateQueries({queryKey:moduleKeys.all});
    } catch { setError('Could not confirm this change. Check the value and preview current records again.'); }
    finally { setBusy(false); }
  }
  return <section aria-label="Correct selected records" className="mb-4 space-y-3 rounded-xl border border-outline-variant p-4 text-sm">
    <div className="flex flex-wrap items-end gap-3">
      <label>Field for {rows.length} records
        <select className="block rounded border bg-surface p-2" disabled={busy || results.length>0} value={field}
          onChange={e => { setField(e.target.value); setValue(''); }}>
          <option value="">Choose a field</option>
          {allowed.map(f => <option key={f.id} value={f.apiName}>{f.label}</option>)}
        </select>
      </label>
      <label>New value
        <Input disabled={busy || results.length>0} type={selected?.type === 'NUMBER' ? 'number' : selected?.type === 'DATE' ? 'date' : 'text'}
          placeholder={selected?.type === 'BOOLEAN' ? 'true or false' : selected?.type === 'DATETIME' ? 'UTC timestamp' : undefined}
          value={value} onChange={e => setValue(e.target.value)} />
      </label>
      {!results.length && <Button disabled={busy || !field || !value.trim()} onClick={() => void submit(true)}>Preview</Button>}
      {ready.length>0 && <Button disabled={busy} onClick={() => void submit(false)}>Apply to {ready.length}</Button>}
      {pending.length>0 && <Button variant="secondary" disabled={busy} onClick={() => void submit(true)}>Preview failed rows again</Button>}
      <Button variant="secondary" disabled={busy} onClick={clear}>Clear selection</Button>
    </div>
    {results.length>0 && <ul aria-live="polite" className="max-h-48 overflow-auto">
      {results.map(item => <li key={item.id} className="break-words py-1">
        {item.id} · {item.status}{'before' in item && <> · {String(item.before ?? 'Empty')} → {String(item.after)}</>}
      </li>)}
    </ul>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
