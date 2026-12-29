'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useProducts, type Product } from '@/hooks/use-products';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';

interface Part {
  productId:string;
  quantity:number;
  product:Product|null;
  isOptional?:boolean;
  unitPrice?:number|string|null;
}
interface Kit {
  id:string;
  name:string;
  sku:string|null;
  currency:string;
  listPrice:number|string;
  isActive:boolean;
  allowItemOverride:boolean;
  items:Part[];
}

const endpoint='/api/finance/product-kits';
const input='rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm';
const headers=(token:string|null):Record<string,string>=>token?{Authorization:'Bearer '+token}:{};

export function useKits(enabled=true) {
  const token=useAuthStore(s=>s.accessToken);
  const tenant=useAuthStore(s=>s.tenantId);
  const actor=useAuthStore(s=>s.userId);
  return useQuery({
    queryKey:['product-kits',tenant,actor],enabled:!!actor && !!tenant && enabled,
    queryFn:async():Promise<Kit[]>=>{
      const res=await fetch(endpoint,{headers:headers(token),cache:'no-store'});
      if (!res.ok) throw new Error('Kits unavailable');
      const result=await res.json();
      if (!result.success || !Array.isArray(result.data)) throw new Error('Kits unavailable');
      return result.data;
    },
  });
}

function KitEditor({kit,done}:{kit?:Kit;done:()=>void}) {
  const token=useAuthStore(s=>s.accessToken);
  const [parts,setParts]=useState<Part[]>(kit?.items??[]);
  const [query,search]=useState('');
  const [page,move]=useState(1);
  const [busy,wait]=useState(false);
  const [error,fail]=useState('');
  const products=useProducts({page,search:query,limit:12,isActive:true});
  const currency=parts[0]?.product?.currency;
  const total=parts.reduce((sum,p)=>sum+p.quantity*Number(p.product?.listPrice??0),0);
  const valid=!!currency && parts.every(i=>i.product?.currency===currency && Number.isInteger(i.quantity) && i.quantity>0);
  return <form className="space-y-3 rounded border border-outline-variant p-4 text-sm" onSubmit={async e=>{
    e.preventDefault();
    if (!valid || busy) return;
    const form=new FormData(e.currentTarget);
    wait(true);fail('');
    try {
      const res=await fetch(endpoint+(kit?'?id='+encodeURIComponent(kit.id):''),{
        method:kit?'PATCH':'POST',headers:{...headers(token),'Content-Type':'application/json'},
        body:JSON.stringify({name:String(form.get('name')).trim(),sku:String(form.get('sku')).trim(),
          isActive:form.has('active'),currency,listPrice:Number(total.toFixed(3)),allowItemOverride:true,
          items:parts.map(({productId,quantity},sortOrder)=>({productId,quantity,sortOrder}))}),
      });
      const body=await res.json();
      if (!res.ok || !body.success || !body.data?.id) fail(body.error?.message??'Check kit name, currency and component availability.');
      else done();
    } catch {fail('Could not confirm save. Refresh the kit list before retrying.');}
    finally {wait(false);}
  }}>
    <fieldset disabled={busy} className="space-y-3">
      <legend className="mb-2 font-semibold">{kit?'Edit kit':'Create kit'}</legend>
      <div className="flex flex-wrap items-center gap-3">
        <label>Kit name <input name="name" className={input} defaultValue={kit?.name} required maxLength={180}/></label>
        <label>SKU <input name="sku" className={input} defaultValue={kit?.sku??''} maxLength={100}/></label>
        <label><input type="checkbox" name="active" defaultChecked={kit?.isActive??true}/> Available to quote</label>
      </div>
      <label>Find a component <input className={input} value={query} onChange={e=>{search(e.target.value);move(1);}}/></label>
      <div className="flex flex-wrap gap-2">
        {products.isError && <p role="alert">Catalog unavailable.</p>}
        {products.data?.data.map(p=><button type="button" className={input+' disabled:opacity-40'} key={p.id}
          disabled={parts.some(i=>i.productId===p.id)|| (!!currency&&currency!==p.currency)}
          onClick={()=>setParts([...parts,{productId:p.id,quantity:1,product:p}])}>+ {p.name} · {p.sku} · {p.currency}</button>)}
      </div>
      <div className="flex gap-4"><button type="button" disabled={page===1} onClick={()=>move(page-1)}>Previous</button>
        <span>Page {page}</span><button type="button" disabled={!products.data?.hasNextPage} onClick={()=>move(page+1)}>Next</button>
      </div>
      {parts.map((part,index)=><div key={part.productId} className="flex items-center justify-between gap-2">
        <span>{part.product?.name??'Unavailable component'}</span>
        <label>Quantity <input type="number" min={1} max={1000000} required className={input+' w-24'}
          value={part.quantity||''} onChange={e=>setParts(parts.map((p,i)=>i===index?{...p,quantity:Number(e.target.value)}:p))}/></label>
        <button type="button" className="text-error underline" onClick={()=>setParts(parts.filter(p=>p!==part))}>Remove</button>
      </div>)}
      {valid && <p>Catalog subtotal · {currency} {Number(total.toFixed(3))}. Quotes use current component pricing.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="flex gap-3"><Button type="submit" disabled={!valid||busy}>Save kit</Button><button type="button" onClick={done}>Cancel</button></div>
    </fieldset>
  </form>;
}

function componentKit(kit:Kit) {
  return kit.allowItemOverride && kit.items.every(p=>!p.isOptional && p.unitPrice==null);
}

export function Kits({query}:{query:ReturnType<typeof useKits>}) {
  const can=useAuthStore(s=>s.hasPermission);
  const [editor,edit]=useState<Kit|null|undefined>(undefined);
  const done=()=>{ edit(undefined); void query.refetch(); };
  if(query.isError) return <p role="alert">Kits unavailable. <button onClick={done}>Retry</button></p>;
  if(query.isLoading) return <p>Loading kits…</p>;
  return <div className="space-y-3">
    {editor!==undefined?<KitEditor kit={editor??undefined} done={done}/>:can('products:create')&&<Button onClick={()=>edit(null)}>New kit</Button>}
    {query.data?.length===0 && <p>No kits saved.</p>}
    {query.data?.map(kit=><div key={kit.id} className="border-t border-outline-variant py-3 text-sm">
      <div className="flex justify-between"><strong>{kit.name} {kit.sku} · {kit.currency} {kit.listPrice} {!kit.isActive && ' · Inactive'}</strong>
        {editor===undefined && can('products:update') && componentKit(kit) && <button className="underline" onClick={()=>edit(kit)}>Edit</button>}</div>
      <p>{kit.items.map(i=>i.quantity+' × '+(i.product?.name??'Unavailable')).join(' · ')}</p>
      {!componentKit(kit) && <p>Managed kit with special pricing or optional components.</p>}
    </div>)}
  </div>;
}

export function KitPicker({currency,add}:{currency:string;add:(p:Product,quantity:number)=>void}) {
  const can=useAuthStore(s=>s.hasPermission('products:read'));
  const query=useKits(can);
  if (!can) return null;
  if(query.isError) return <p className="text-sm">Kits unavailable. <button type="button" onClick={()=>void query.refetch()}>Retry</button></p>;
  const kits=(query.data??[]).filter(k=>k.isActive && k.currency===currency && componentKit(k));
  if (!kits.length) return null;
  return <details className="mt-3 text-sm"><summary>Add kit components</summary>
    <p>Each component becomes a separate line. Current pricing, discounts and taxes apply.</p>
    {kits.map(k=><button type="button" key={k.id} className={input+' me-2 mt-2 disabled:opacity-40'}
      disabled={!k.items.length || k.items.some(i=>!i.product)}
      onClick={()=>k.items.forEach(i=>{if(i.product)add(i.product,i.quantity);})}>{k.name} · {k.items.length} components</button>)}
  </details>;
}
