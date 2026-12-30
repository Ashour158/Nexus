'use client';

import { useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';

const control='rounded-md border border-outline-variant bg-surface p-2 text-sm';
const title=(key:string)=>key.replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[_-]/g,' ')
  .replace(/^./,letter=>letter.toUpperCase()).replace(/\b[A-Z][a-z]+\b/g,(word,index)=>index?word.toLowerCase():word);

function objectValue(value:string):Record<string,unknown>|null {
  if (!value.trim()) return {};
  try {
    const parsed:unknown=JSON.parse(value);
    return parsed && typeof parsed==='object' && !Array.isArray(parsed) ? parsed as Record<string,unknown> : null;
  } catch {return null;}
}

// The action handler serializes the body itself. Parse structured editor
// strings once at the boundary, while retaining older free-form content.
export function deliveryNodes<T extends {type:string; config?:Record<string,unknown>}>(nodes:T[]) {
  return nodes.map(node=>{
    if(node.type!=='WEBHOOK' || !node.config) return node;
    const config={...node.config};
    for(const key of ['body','headers']) {
      const value=config[key];
      if(typeof value==='string' && value.trim()) config[key]=objectValue(value) ?? value;
    }
    return {...node,config};
  });
}

// Edit scalar fields without flattening nested developer data or silently
// turning numeric and boolean conditions into string comparisons.
export function WorkflowFields({value,change,disabled,rawLabel,legend}:{
  value:string;change:(value:string)=>void;disabled?:boolean;rawLabel:string;legend:string;
}) {
  const advanced=useAuthStore(s=>s.hasPermission('integrations:manage'));
  const fields=objectValue(value);
  const [key,setKey]=useState('');
  const [kind,setKind]=useState('text');
  const next=key.trim();
  const allowed=!!fields && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(next) &&
    !['constructor','prototype'].includes(next) && !Object.hasOwn(fields,next);
  const edit=(name:string,data:unknown)=>change(JSON.stringify({...fields,[name]:data}));
  return <fieldset disabled={disabled} className="my-3 space-y-2 text-sm">
    <legend className="font-medium">{legend}</legend>
    {!fields && <p role="status">Custom content is preserved. Ask an integration manager to edit it.</p>}
    {fields && <>
      {Object.entries(fields).map(([name,item])=>{
        const caption=title(name);
        if(typeof item!=='number' && typeof item!=='string' && typeof item!=='boolean') {
          return <p key={name}>{caption} · Nested data preserved</p>;
        }
        return <div key={name} className="flex items-end gap-2">
          <label className="flex min-w-0 flex-1 flex-col gap-1">{caption}
            {typeof item==='boolean' ?
              <select className={control} value={String(item)} onChange={e=>edit(name,e.target.value==='true')}>
                <option value="true">Yes</option><option value="false">No</option>
              </select> :
              <input className={control} type={typeof item==='number'?'number':'text'} step={typeof item==='number'?'any':undefined}
                value={item} onChange={e=>edit(name,typeof item==='number'?Number(e.target.value):e.target.value)}/>}
          </label>
          <button type="button" aria-label={'Remove '+caption} className="p-2 underline" onClick={()=>edit(name,undefined)}>Remove</button>
        </div>;
      })}
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-0 flex-1 flex-col gap-1">Field name
          <input className={control} value={key} maxLength={80} placeholder="e.g. industry" onChange={e=>setKey(e.target.value)}/>
        </label>
        <label className="flex flex-col gap-1">Value type
          <select className={control} value={kind} onChange={e=>setKind(e.target.value)}>
            <option value="text">Text</option><option value="number">Number</option><option value="boolean">Yes or no</option>
          </select>
        </label>
        <button type="button" className="p-2 font-semibold underline disabled:opacity-50" disabled={!allowed}
          onClick={()=>{if(allowed){edit(next,kind==='number'?0:kind==='boolean'?false:'');setKey('');}}}>Add field</button>
      </div>
      {next && !allowed && <p role="status">Choose an unused field name starting with a letter. Use letters, numbers and underscores.</p>}
    </>}
    {advanced && <details><summary className="cursor-pointer">Developer tools</summary>
      <label className="block">{rawLabel}
        <textarea rows={4} className={control+' mt-1 w-full font-mono text-xs'} value={value} onChange={e=>change(e.target.value)}/>
      </label>
    </details>}
  </fieldset>;
}

// Only seed new actions. Saved configurations, including extensions supplied by
// integrations, round-trip as entered when a user edits a single field.
export function actionDefaults(type:string):Record<string,unknown> {
  switch(type) {
    case 'NOTIFY': case 'SEND_NOTIFICATION': return {title:'Workflow update',message:'Review this record.'};
    case 'EMAIL': case 'SEND_EMAIL': return {subject:'',body:'',to:''};
    case 'CREATE_ACTIVITY': return {type:'CALL',subject:'Follow up',dueInHours:24};
    case 'CREATE_TASK': return {title:'Follow up',dueInHours:24};
    case 'WEBHOOK': return {url:'',method:'POST'};
    case 'UPDATE_FIELD': case 'SET_FIELD': return {entity:'deal',idField:'dealId',field:'',value:''};
    default: return {};
  }
}
