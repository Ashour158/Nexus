'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { PermissionDenied } from '@/components/ui/permission-denied';

type Rule = {
  id: string; name: string; prefix: string; pattern: string; separator: string;
  nextSequence?:number; isActive: boolean; resetPolicy: string; sequenceScope: string;
};

const modules: Record<string, string> = {
  ACCOUNT:'accounts', CONTACT:'contacts', LEAD:'leads', DEAL:'deals', ACTIVITY:'activities', TASK:'tasks',
  RFQ:'rfqs', PRODUCT:'products', QUOTE:'quotes', ORDER:'orders', INVOICE:'invoices', TICKET:'tickets',
  CAMPAIGN:'campaigns', CONTRACT:'contracts', SUBSCRIPTION:'platform subscriptions', WORKFLOW:'workflows',
  FINANCE_SUBSCRIPTION:'customer subscriptions', PRODUCT_KIT:'product kits', DISCOUNT_REQUEST:'discount requests',
  COMMISSION:'commissions', PAYMENT:'payments', INVOICE_CREDIT:'invoice credits', VENDOR:'vendors',
  SEGMENT:'segments', JOURNEY:'marketing journeys', WORKFLOW_JOURNEY:'workflow journeys',
  COMMAND_JOURNEY:'command center journeys', AUTOMATION_RULE:'automation rules',
};
// Only entities with a real detail page should turn a reference into a link.
const details = new Set(['ACCOUNT','CONTACT','LEAD','DEAL','RFQ','PRODUCT','QUOTE','ORDER',
  'INVOICE','TICKET','CAMPAIGN','WORKFLOW']);
const api = apiClients.customModules;
const field = 'mt-1 block w-full rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm';
const formats = [
  { pattern: '{PREFIX}{SEQ:6}', label: 'Sequence' },
  { pattern: '{PREFIX}{YYYY}{SEQ:6}', label: 'Year and sequence' },
  { pattern: '{PREFIX}{YYYY}{MM}{SEQ:6}', label: 'Year, month and sequence' },
  { pattern: '{PREFIX}{YYYY}{MM}{DD}{SEQ:6}', label: 'Year, month, day and sequence' },
];

export default function CodingRulesPage() {
  const [entity, setEntity] = useState('ACCOUNT');
  const tenant = useAuthStore(s => s.tenantId);
  const read = useAuthStore(s => s.hasPermission('settings:read'));
  const registerAccess = useAuthStore(s => s.hasPermission('settings:update'));
  const write = useAuthStore(s => s.roles?.includes('SUPER_ADMIN') && s.hasPermission('settings:update'));
  const query = useQuery({
    queryKey: ['account-coding-rules', tenant, entity],
    enabled: read && Boolean(tenant),
    queryFn: () => api.get<Rule[]>('/coding-rules', { params: { entityType: entity } }),
  });

  if (!read) return <PermissionDenied permission="settings:read" />;
  return (
    <div className="max-w-5xl space-y-5 p-6">
      <header>
        <h1 className="text-xl font-semibold">Record numbering and archive</h1>
        <p className="mt-2 text-sm text-on-surface-variant">
          Use a separate filing sequence for each module. Existing codes and legal document numbers stay unchanged.
          Account rules also supply missing account codes on creation. Only a Super Admin can edit numbering rules.
          {entity === 'QUOTE' && write && <Link className="ms-2 underline" href="/settings/quotes">Configure the printed quote number</Link>}
        </p>
      </header>
      <label className="block max-w-xs text-sm">Module<select className={field} value={entity} onChange={e=>setEntity(e.target.value)}>
        {Object.entries(modules).map(([id,name])=><option key={id} value={id}>{name.charAt(0).toUpperCase()+name.slice(1)}</option>)}
      </select></label>
      {query.isError ? <p role="alert">Could not load numbering rules. <button className="underline" onClick={() => void query.refetch()}>Retry</button></p>
        : !query.data ? <p>Loading numbering rules…</p>
        : query.data.length ? query.data.map(rule => (
          <RuleEditor key={[tenant, rule.id, rule.name, rule.prefix, rule.pattern, rule.separator, rule.nextSequence, rule.resetPolicy, rule.isActive].join(':')}
            saved={rule} write={write} entity={entity} anotherActive={query.data.some(r => r.id !== rule.id && r.isActive)} />
        )) : write ? <RuleEditor key={entity + tenant} entity={entity} write /> : <p>No numbering rule configured.</p>}
      {registerAccess && <Register key={JSON.stringify([tenant,entity,write])} entity={entity} write={Boolean(write)} />}
    </div>
  );
}

function RuleEditor({ saved, write, anotherActive, entity }: { entity:string; saved?: Rule; write: boolean; anotherActive?: boolean }) {
  const qc = useQueryClient();
  const [name, setName] = useState(saved?.name ?? entity.charAt(0)+entity.slice(1).toLowerCase()+' reference');
  const [prefix, setPrefix] = useState(saved?.prefix ?? entity.slice(0,3));
  const [separator, setSeparator] = useState(saved?.separator ?? '-');
  const [pattern, setPattern] = useState(saved?.pattern ?? formats[0].pattern);
  const [reset,setReset] = useState(saved?.resetPolicy ?? 'NEVER');
  const [minimum,setMinimum]=useState(saved?.nextSequence ?? 1);
  const [active, setActive] = useState(saved?.isActive ?? true);
  const preview = useMutation({
    mutationFn: () => api.post<{ previewCode: string }>('/coding-rules/' + saved!.id + '/preview', { sampleInputs: {} }),
  });
  const save = useMutation({
    mutationFn: async () => {
      const body = { name: name.trim(), prefix: prefix.trim(), separator, pattern, resetPolicy:reset, nextSequence:minimum, isActive: active };
      if (saved) return api.patch('/coding-rules/' + saved.id, body);
      return api.post('/coding-rules', { ...body, entityType: entity, sequenceScope: 'TENANT',
        isRequired: false, isManualOverrideAllowed: true });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['account-coding-rules'] }),
  });
  const known = formats.find(f => f.pattern === pattern);
  const now = new Date();
  const sample = [prefix.trim(), pattern.includes('{YYYY}') && String(now.getUTCFullYear()), pattern.includes('{MM}') && String(now.getUTCMonth()+1).padStart(2,'0'), pattern.includes('{DD}') && String(now.getUTCDate()).padStart(2,'0'), String(minimum).padStart(6,'0')]
    .filter(Boolean).join(separator);
  const conflict = Boolean(active && anotherActive && !saved?.isActive);
  const monthly = reset==='DAILY' || reset==='MONTHLY' || saved?.sequenceScope==='MONTH';
  const yearly = monthly || reset==='YEARLY' || saved?.sequenceScope==='YEAR';
  const needsDate = active && ((yearly && !pattern.includes('{YYYY}') && !pattern.includes('{YY}')) ||
    (monthly && !pattern.includes('{MM}')) || (reset==='DAILY' && !pattern.includes('{DD}')));
  const valid = Boolean(!needsDate && Number.isInteger(minimum) && minimum>0 && minimum<=999999999 && name.trim() && (known || pattern === saved?.pattern) && !conflict);
  return (
    <form className="space-y-4 rounded-lg border border-outline-variant bg-surface p-5"
      onSubmit={e => { e.preventDefault(); if (write && valid && !save.isPending) save.mutate(); }}>
      <fieldset disabled={!write || save.isPending} className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
        <label>Rule name<input className={field} required maxLength={100} value={name} onChange={e => setName(e.target.value)} /></label>
        <label>Prefix<input className={field} maxLength={20} value={prefix} onChange={e => setPrefix(e.target.value)} /></label>
        <label>Format<select className={field} value={pattern} onChange={e => setPattern(e.target.value)}>
          {saved && !formats.some(f => f.pattern === saved.pattern) && <option value={saved.pattern}>{saved.pattern}</option>}
          {formats.map(f => <option key={f.pattern} value={f.pattern}>{f.label}</option>)}
        </select></label>
        <label>Reset sequence (UTC)<select className={field} value={reset} onChange={e=>setReset(e.target.value)}>
          <option value="NEVER">Never</option><option value="YEARLY">Every year</option>
          <option value="MONTHLY">Every month</option><option value="DAILY">Every day</option>
        </select></label>
        <label>Starting number<input className={field} type="number" min={1} max={999999999} step={1} required
          value={minimum || ''} onChange={e=>setMinimum(Number(e.target.value))} />
          <span className="text-xs text-on-surface-variant">Existing sequences can advance but never move backwards.</span></label>
        <label>Separator<input className={field} maxLength={5} value={separator} onChange={e => setSeparator(e.target.value)} /></label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} />Active</label>
      </fieldset>
      {needsDate && <p role="alert">Choose a format with the year and any month or day needed to distinguish each reset.</p>}
      {saved && saved.sequenceScope!=='TENANT' && <p className="text-sm">Sequence scope · {saved.sequenceScope.toLowerCase()}</p>}
      {known && <p className="text-sm">Format example · <strong>{sample}</strong></p>}
      {conflict && <p role="alert">Deactivate the other rule before enabling this one.</p>}
      <div className="flex flex-wrap gap-3">
        {write && <Button type="submit" disabled={!valid || save.isPending}>{saved ? 'Save changes' : 'Create rule'}</Button>}
        {saved && <Button type="button" variant="secondary" disabled={preview.isPending} onClick={() => preview.mutate()}>Preview saved rule</Button>}
      </div>
      {preview.data && <p role="status">Saved format example · {preview.data.previewCode}</p>}
      {save.isError && <p role="alert">Unable to save this numbering rule. Check your permissions and retry.</p>}
      {preview.isError && <p role="alert">Unable to preview the saved rule.</p>}
    </form>
  );
}

type Entry = { id:string; entityId:string; code:string; sourceCode?:string; allocatedAt:string; archivedAt?:string; restoredAt?:string };
const filingClients: Record<string, keyof typeof apiClients> = {
  ACCOUNT:'crm',CONTACT:'crm',LEAD:'crm',DEAL:'crm',ACTIVITY:'crm',TASK:'crm',
  RFQ:'finance',QUOTE:'finance',INVOICE:'finance',PRODUCT:'finance',ORDER:'finance',CONTRACT:'finance',
  TICKET:'tickets',SUBSCRIPTION:'billingRegister',WORKFLOW:'workflow',CAMPAIGN:'campaigns',
  FINANCE_SUBSCRIPTION:'finance',PRODUCT_KIT:'finance',DISCOUNT_REQUEST:'finance',COMMISSION:'finance',
  INVOICE_CREDIT:'finance',VENDOR:'finance',PAYMENT:'finance',JOURNEY:'campaigns',SEGMENT:'campaigns',
  WORKFLOW_JOURNEY:'workflow',COMMAND_JOURNEY:'workflow',AUTOMATION_RULE:'workflow',
};
type CodeReview = {
  entries:Array<{id:string;name:string;updatedAt:string;code:string|null;reason:'conflict'|'unavailable'|null}>;
  after:string|null;
};
function AccountCodeReview() {
  const tenant = useAuthStore(s=>s.tenantId);
  const qc = useQueryClient();
  const path = '/accounts/code-recovery';
  const preview = useMutation({
    mutationFn:async (after?:string)=>{
      if (!tenant || useAuthStore.getState().tenantId!==tenant) throw new Error('Workspace changed');
      return apiClients.crm.post<CodeReview>(path,{action:'preview',after});
    },
  });
  const proposed = preview.data?.entries.filter(row=>row.code).map(({id,updatedAt,code})=>({id,updatedAt,code})) ?? [];
  const apply = useMutation({
    mutationFn:async ()=>{
      if (!tenant || useAuthStore.getState().tenantId!==tenant) throw new Error('Workspace changed');
      return apiClients.crm.post<{applied:number}>(path,{action:'apply',entries:proposed});
    },
    onSuccess:async ()=>{await qc.invalidateQueries({queryKey:['accounts']});},
  });
  const busy = preview.isPending || apply.isPending;
  function inspect(after?:string) {
    apply.reset();
    preview.mutate(after);
  }
  return <div className="space-y-2 rounded border border-outline-variant p-3">
    <h3 className="font-semibold">Missing account codes</h3>
    <p>Review up to ten active accounts at a time. Only empty codes can be filled from the filing register. Accounts on hold are excluded.</p>
    <Button type="button" variant="secondary" disabled={busy} onClick={()=>inspect()}>
      {preview.isPending?'Checking accounts...':'Review missing codes'}
    </Button>
    {preview.isError && <p role="alert">Could not read account references. Retry the review.</p>}
    {preview.data && !apply.isSuccess && (preview.data.entries.length ?
      <ul className="divide-y divide-outline-variant">{preview.data.entries.map(row=>
        <li key={row.id} className="flex flex-wrap justify-between gap-2 py-2">
          <Link href={'/accounts/'+encodeURIComponent(row.id)} className="underline">{row.name}</Link>
          <span>{row.code ?? (row.reason==='conflict'?'Code already used':'No matching active reference. Check the filing register.')}</span>
        </li>)}</ul> : <p role="status">No missing codes in eligible accounts.</p>)}
    {apply.isError && <p role="alert">Could not confirm the update. Review missing codes again before retrying.</p>}
    {apply.data && <p role="status">Account codes filled: {apply.data.applied}</p>}
    {!!proposed.length && !apply.isSuccess && <Button type="button" disabled={busy || apply.isError} onClick={()=>apply.mutate()}>
      {apply.isPending?'Saving...':'Fill reviewed codes ('+proposed.length+')'}
    </Button>}
    {preview.data?.after && <Button type="button" disabled={busy} variant="secondary" onClick={()=>inspect(preview.data?.after ?? undefined)}>
      Next accounts
    </Button>}
  </div>;
}

const filingState = {
  matched:'Matches', missing:'No filing reference', archived:'Archived reference',
  changed:'Source number differs', conflict:'Identity conflict', uncoded:'Missing account code',
};
type ReviewEntry = {
  entityId:string; code:string|null; sourceCode:string|null;
  source:'active'|'archived'|'held'; status:keyof typeof filingState;
};
type Review = { entries:ReviewEntry[]; after:string|null };

function ReferenceReview({entity,blocked}:{entity:string;blocked:boolean}) {
  const tenant = useAuthStore(s=>s.tenantId);
  const [totals,setTotals] = useState({checked:0,missing:0,protected:0,exceptions:0});
  const [last,setLast] = useState<Review>();
  const review = useMutation({
    mutationFn:async (after?:string) => {
      if (!tenant || useAuthStore.getState().tenantId!==tenant) throw new Error('Workspace changed');
      const client = apiClients[filingClients[entity]!] as typeof apiClients.crm;
      const result = await client.get<Review>('/settings/reference-repair',{
        params:{entityType:entity,inspect:'filings',after},
      });
      // An older service may return only background scanner status.
      if (!Array.isArray(result?.entries) || result.entries.some(row =>
        !Object.hasOwn(filingState,row.status) || !['active','archived','held'].includes(row.source))) {
        throw new Error('Filing review unavailable');
      }
      return result;
    },
    onSuccess:(result,after)=>{
      const next = after ? {...totals} : {checked:0,missing:0,protected:0,exceptions:0};
      for (const entry of result.entries) {
        next.checked++;
        if (entry.source!=='active' || entry.status==='archived') next.protected++;
        else if (entry.status==='missing') next.missing++;
        else if (entry.status!=='matched') next.exceptions++;
      }
      setTotals(next);
      setLast(result);
    },
  });
  const issues = last?.entries.filter(row=>row.status!=='matched' || row.source!=='active');
  return <section aria-label="Source comparison" className="space-y-2 rounded border border-outline-variant p-3">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><strong>Compare source records</strong>
        <p>Read-only review in groups of 50. Check differences before assigning missing references.</p>
      </div>
      <Button type="button" variant="secondary" disabled={blocked || review.isPending}
        onClick={()=>review.mutate(last?.after ?? undefined)}>
        {review.isPending?'Comparing…':last?.after?'Compare next group':last?'Compare again':'Compare records'}
      </Button>
    </div>
    {review.isError && <p role="alert">Comparison unavailable. No changes made. Retry this group.</p>}
    {last && <>
      <p role="status">{totals.checked} reviewed · {totals.missing} missing {totals.missing===1?'reference':'references'} · {totals.protected} on hold or archived · {totals.exceptions} {totals.exceptions===1?'difference':'differences'} · {last.after?'More records available':'Review complete'}</p>
      {!!issues?.length && <div className="overflow-x-auto">
        <table className="w-full text-start"><caption className="text-start">Exceptions in this group</caption>
          <thead><tr>{['Source record','Reference','Finding'].map(col=><th key={col} className="py-2 text-start">{col}</th>)}</tr></thead>
          <tbody>{issues.map(row=><tr key={row.entityId} className="border-t border-outline-variant">
            <td className="py-2">{details.has(entity) && row.source==='active' ?
              <Link className="underline" href={'/'+modules[entity]+'/'+encodeURIComponent(row.entityId)}>{row.sourceCode || 'Open record'}</Link> :
              row.sourceCode || '—'}</td>
            <td>{row.code ?? '—'}</td>
            <td>{row.source==='held'?'On hold · ':row.source==='archived'?'Archived source · ':''}{filingState[row.status]}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {totals.exceptions>0 && <p>Resolve differences in the source or review the original filing. Rechecking never replaces an existing number.</p>}
    </>}
  </section>;
}

function Register({entity,write}:{entity:string;write:boolean}) {
  const tenant = useAuthStore(s=>s.tenantId);
  const qc = useQueryClient();
  const [archived,setArchived] = useState(false);
  const [page,setPage] = useState(1);
  const [search,setSearch] = useState('');
  const path = '/coding-rules/register/records';
  const [cursor,setCursor]=useState<string>();
  const [total,setTotal]=useState(0);
  const recovery=useQuery({
    queryKey:['reference-recovery',tenant,entity],
    enabled:Boolean(write && tenant && filingClients[entity]),
    refetchInterval:60000,
    queryFn:async()=>{
      const client=apiClients[filingClients[entity]!] as typeof apiClients.crm;
      return client.get<{enabled:boolean; discoveryAvailable?:boolean; completed?:number|null; retrying?:boolean; scanning?:boolean}>(
        '/settings/reference-repair',{params:{entityType:entity}});
    },
  });
  const repair=useMutation({
    mutationFn:async()=>{
      const key=filingClients[entity];
      if(!key || useAuthStore.getState().tenantId!==tenant) throw new Error('Workspace changed');
      const client=apiClients[key] as typeof apiClients.crm;
      return client.post<{checked:number;after:string|null}>('/settings/reference-repair',{entityType:entity,after:cursor});
    },
    onSuccess:async result=>{
      setTotal(last=>(cursor?last:0)+result.checked);
      setCursor(result.after??undefined);
      await qc.invalidateQueries({queryKey:['register',tenant,entity]});
    },
  });
  const records = useQuery({
    queryKey:['register',tenant,entity,archived,page,search],
    queryFn:()=>api.get<{rows:Entry[]; more:boolean}>(path,{params:{entityType:entity, archived, page, search}}),
  });
  const move = useMutation({
    mutationFn:(id:string)=>api.patch(path+'/'+id,{archive:!archived}),
    onSuccess:async ()=>{if (records.data?.rows.length===1 && page>1)setPage(page-1);await qc.invalidateQueries({queryKey:['register',tenant,entity]});},
  });
  return <section className="space-y-3 border-t border-outline-variant pt-5 text-sm">
    <h2 className="text-lg font-semibold">Filing register</h2>
    {write ? <ReferenceReview entity={entity} key={JSON.stringify([repair.submittedAt,move.submittedAt])}
      blocked={repair.isPending || move.isPending}/> :
      <p>Read-only register. Only a Super Admin can check sources, archive or restore references.</p>}
    {write && <>
    <div className="flex flex-wrap items-center gap-3 rounded border border-outline-variant p-3">
      <div className="flex-1">
        <strong>Check imported and existing records</strong>
        <p>Assign missing references in groups of ten. Held and archived sources are skipped. Existing references stay unchanged.</p>
        {filingClients[entity] && <p className="mt-1 text-on-surface-variant" role="status">
          {recovery.isError ? 'Automatic check status unavailable. You can still check manually.'
            : !recovery.data ? 'Loading automatic check status…'
            : !recovery.data.enabled ? 'Automatic checks are unavailable for this service.'
            : recovery.data.retrying ? 'Automatic check interrupted. The same group will be retried.'
            : recovery.data.scanning ? 'Automatic check in progress.'
            : recovery.data.completed ? 'Last automatic check finished '+new Date(recovery.data.completed).toLocaleString()
            : 'Waiting for the first automatic check.'}
        </p>}
        {recovery.data?.discoveryAvailable===false && <p role="alert">Background workspace discovery is unavailable. Recovery currently requires an active workspace session.</p>}
        {repair.isSuccess && <p role="status">{total} checked · {cursor?'More records available':'Check complete'}</p>}
        {repair.isError && <p role="alert">Check paused. Some references may have been saved. Retry this group safely.</p>}
      </div>
      <Button type="button" variant="secondary" disabled={repair.isPending || move.isPending} onClick={()=>repair.mutate()}>
        {repair.isPending?'Checking…':repair.isError?'Retry group':cursor?'Check next group':'Check references'}
      </Button>
    </div>
    {entity==='ACCOUNT' && <AccountCodeReview />}
    <p>Archive a filing reference to take it out of the active register. The original record and its business status stay unchanged.</p>
    </>}
    <div className="flex flex-wrap items-center gap-2">
      {[false,true].map(state=><Button key={String(state)} variant={state===archived?'primary':'secondary'} disabled={move.isPending} aria-pressed={state===archived} onClick={()=>{setArchived(state);setPage(1);}}>{state?'Archived':'Active'}</Button>)}
      <input className={field+' max-w-xs'} type="search" aria-label="Find reference" placeholder="Find reference or source number" value={search} maxLength={100} onChange={e=>{setSearch(e.target.value);setPage(1);}}/>
    </div>
    {move.isError && <p role="alert">Reference not changed. Refresh the register and retry.</p>}
    {records.isError ? <button onClick={()=>void records.refetch()}>Unable to load the register. Retry</button> :
      !records.data ? <p>Loading references…</p> : !records.data.rows.length ? <p>No matching references.</p> :
      <div className="overflow-x-auto"><table className="w-full text-start">
        <thead><tr>{['Reference','Source number',archived?'Archived':'Registered',...(write?['Action']:[])].map(title=><th key={title} className="py-2 text-start">{title}</th>)}</tr></thead>
        <tbody>{records.data.rows.map(row=><tr className="border-t border-outline-variant" key={row.id}>
          <td className="py-2">{!details.has(entity) ? row.code :
            <Link className="font-semibold underline" href={'/'+modules[entity]+'/'+encodeURIComponent(row.entityId)}>{row.code}</Link>}</td>
          <td>{row.sourceCode || '—'}</td>
          <td>{new Date(row.archivedAt || row.allocatedAt).toLocaleDateString()}</td>
          {write && <td><Button variant="secondary" disabled={move.isPending} onClick={()=>move.mutate(row.id)}>{archived?'Restore':'Archive'}</Button></td>}
        </tr>)}</tbody>
      </table></div>}
    <div className="flex items-center gap-3">
      <Button variant="secondary" disabled={page===1 || move.isPending} onClick={()=>setPage(page-1)}>Previous</Button>
      Page {page}
      <Button variant="secondary" disabled={!records.data?.more || move.isPending} onClick={()=>setPage(page+1)}>Next</Button>
    </div>
  </section>;
}
