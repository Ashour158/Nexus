'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { PermissionDenied } from '@/components/ui/permission-denied';

const fields = {
  deal: ['status','amount','currency','probability','expectedCloseDate','forecastCategory','lostReason','source','stageId','name'],
  account: ['accountKind','industry','currency','name','website','country','phone','vatNumber','status'],
  lead: ['source','company','industry','status','phone','email','country','jobTitle','firstName','lastName'],
  contact: ['email','phone','accountId','jobTitle','firstName','lastName'],
};
const operators = { eq:'equals', neq:'does not equal', contains:'contains', gt:'is above', lt:'is below', isNull:'is empty', isNotNull:'is filled' };
type Module = keyof typeof fields;
type Rule = { id:string; name:string; errorMessage:string; isActive:boolean };
const label = (value: string) => value.replace(/[A-Z]/g, letter => ' ' + letter.toLowerCase()).replace(/^./, letter => letter.toUpperCase());
const input = 'mt-1 block w-full rounded border border-outline-variant bg-surface px-3 py-2';
const path = '/validation-rules';

export default function LiveRules() {
  const [module, select] = useState<Module>('deal');
  const tenant = useAuthStore(s => s.tenantId);
  const read = useAuthStore(s => s.hasPermission('settings:read'));
  const write = useAuthStore(s => s.hasPermission('settings:update'));
  if (!read) return <PermissionDenied permission="settings:read" />;
  return <main className="max-w-4xl space-y-5 p-6 text-sm">
    <h1 className="text-xl font-semibold">Validation rules</h1>
    <p>Require evidence before saving a record or closing a deal. Use exact status values such as WON or LOST.</p>
    <label className="block max-w-xs">Module<select className={input} value={module} onChange={e=>select(e.target.value as Module)}>
      {Object.keys(fields).map(m=><option key={m} value={m}>{label(m)}s</option>)}
    </select></label>
    <Rules key={tenant + ':' + module} module={module} write={write}/>
  </main>;
}

function Rules({ module, write }: {module:Module; write:boolean}) {
  const api = apiClients.crm;
  const qc = useQueryClient();
  const queryKey = ['validation-rules', useAuthStore(s=>s.tenantId), module];
  const query = useQuery({queryKey, queryFn:()=>api.get<Rule[]>(path,{params:{objectType:module}})});
  const [when, setWhen] = useState('');
  const [op, setOp] = useState('eq');
  const [value, setValue] = useState('');
  const [target, setTarget] = useState(fields[module][1] ?? '');
  const [customField, setCustomField] = useState('');
  const [min, setMin] = useState('');
  const [max, setMax] = useState('');
  const [message, setMessage] = useState('');
  const needsValue = !!when && !['isNull','isNotNull'].includes(op);
  const range = !!(min||max);
  const save = useMutation({
    mutationFn: async (rule?: Rule) => {
      if (rule) return api.patch(path+'/'+rule.id,{isActive:!rule.isActive});
      const condition = when ? {field:when, op, ...(needsValue ? {value:['amount','probability'].includes(when) && op!=='contains' ? Number(value) : value.trim()} : {})} : {};
      const requiredField = target === 'custom' ? 'customFields.'+customField : target;
      const requirement = {field:requiredField, rule:range ? {...(min ? {min:Number(min)} : {}), ...(max ? {max:Number(max)} : {})} : 'required'};
      const name = (when ? label(when)+' '+operators[op as keyof typeof operators]+' '+(needsValue ? value.trim() : '')+' → ' : '') + (target === 'custom' ? customField : label(target)) + (range ? ' between '+(min||'−∞')+' and '+(max||'∞') : ' required');
      return api.post(path,{objectType:module, name, condition, requirement, errorMessage:message.trim()});
    },
    onSuccess: async (_,rule) => { if(!rule)setMessage(''); await qc.invalidateQueries({queryKey}); },
  });
  const options = fields[module].map(f=><option key={f} value={f}>{label(f)}</option>);
  return <>
    {query.isError ? <p role="alert">Unable to load rules. <button onClick={()=>void query.refetch()}>Retry</button></p> :
      query.data?.length === 0 ? <p>No rules yet.</p> : query.data?.map(r=>
        <div key={r.id} className="flex justify-between gap-4 border-b border-outline-variant pb-3">
          <div><strong>{r.name}</strong><p>{r.errorMessage}</p></div>
          {write ? <Button variant="secondary" disabled={save.isPending} onClick={()=>save.mutate(r)}>{r.isActive?'Deactivate':'Activate'}</Button> : <span>{r.isActive?'Active':'Inactive'}</span>}
        </div>)}
    {write && <form className="space-y-4 rounded-lg border border-outline-variant p-5" onSubmit={e=>{e.preventDefault();save.mutate(undefined);}}>
      <h2 className="text-lg font-semibold">Create a rule</h2>
      <div className="grid gap-4 sm:grid-cols-3">
        <label>When<select className={input} value={when} onChange={e=>{setWhen(e.target.value);setValue('');}}><option value="">Always</option>{options}</select></label>
        {when && <label>Condition<select className={input} value={op} onChange={e=>setOp(e.target.value)}>{Object.entries(operators).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>}
        {needsValue && <label>Value<input type={['amount','probability'].includes(when)?'number':'text'} step="any" className={input} maxLength={70} required value={value} onChange={e=>setValue(e.target.value)}/></label>}
        <label>Require<select className={input} value={target} onChange={e=>{setTarget(e.target.value);setMin('');setMax('');}}>{options}<option value="custom">Custom field</option></select></label>
        {target==='custom' && <label>Custom field key<input className={input} required maxLength={50} pattern="[a-zA-Z][a-zA-Z0-9_]*" value={customField} onChange={e=>setCustomField(e.target.value)}/></label>}
        {['amount','probability'].includes(target) && <><label>Minimum (optional)<input type="number" step="any" className={input} value={min} onChange={e=>setMin(e.target.value)}/></label>
        <label>Maximum (optional)<input type="number" step="any" min={min||undefined} className={input} value={max} onChange={e=>setMax(e.target.value)}/></label></>}
      </div>
      <label className="block">Message for the user<input className={input} maxLength={300} required value={message} onChange={e=>setMessage(e.target.value)}/></label>
      <Button type="submit" disabled={save.isPending||!message.trim()||(needsValue&&!value.trim())}>Create and activate</Button>
    </form>}
    {save.isError && <p role="alert">The rule could not be saved. Check the fields and permissions.</p>}
    {save.isSuccess && <p role="status">Rule saved.</p>}
  </>;
}
