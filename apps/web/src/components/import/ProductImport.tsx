'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { prepareProducts, productExample, productFields, repairProduct, type ImportRow } from './product-import';
import { workbookFile } from './migration-wizard';

export function ProductImport() {
  const tenant=useAuthStore(s=>s.tenantId), actor=useAuthStore(s=>s.userId);
  const allowed=useAuthStore(s=>s.hasPermission('data:import') && s.hasPermission('products:create'));
  if(!tenant || !actor || !allowed) return null;
  return <CatalogFile key={JSON.stringify([tenant,actor])} tenant={tenant} actor={actor}/>;
}

function CatalogFile({tenant,actor}:{tenant:string;actor:string}) {
  const [open,show]=useState(false);
  const [rows,setRows]=useState<ImportRow[]>([]);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [editing, setEditing] = useState<number>();
  const review = rows.find(entry => entry.row === editing);
  const client=useQueryClient();
  const ready=rows.filter(row=>row.product && !row.saved && !row.issue);
  async function sample(){
    try {
      const {writeWorkbook}=await import('./workbook');
      const link=document.createElement('a');
      link.href=URL.createObjectURL(new Blob([writeWorkbook(productExample)]));
      link.download='products-template.xlsx';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    } catch { setError('The Excel template could not be generated. Use the CSV template.'); }
  }
  async function read(file:File){
    setRows([]);setError('');setBusy(true);setEditing(undefined);
    try {
      if(file.size>5_000_000 || !/\.(csv|xlsx)$/i.test(file.name)) throw new Error('Choose an Excel or CSV file up to 5 MB.');
      const source=/\.xlsx$/i.test(file.name) ? await workbookFile(file) : file;
      setRows(prepareProducts(new TextDecoder('utf-8',{fatal:true}).decode(await source.arrayBuffer())));
    } catch(e) { setError(e instanceof Error ? e.message : 'Could not read this file.'); }
    finally {setBusy(false);}
  }
  async function submit(){
    if(busy || editing != null || !ready.length) return;
    setError('');
    setBusy(true);
    try {
      for(const entry of ready) {
        const state=useAuthStore.getState();
        if(state.tenantId!==tenant || state.userId!==actor || !state.hasPermission('products:create') || !state.hasPermission('data:import')) break;
        try {
          const saved=await apiClients.finance.post<{id:string}>('/products',entry.product);
          if(!saved?.id) throw new Error('Unconfirmed');
          setRows(list=>list.map(row=>row===entry ? {...row,saved:true}:row));
        } catch (err) {
          const status=(err as {response?:{status?:number}})?.response?.status;
          const issue = status === 409 ? 'SKU already in use' :
            status === 422 && err instanceof Error ? err.message : 'Not confirmed. Check this SKU in the catalog before retrying.';
          setRows(list=>list.map(row=>row===entry ? {...row,issue}:row));
          if(!status || status===401 || status===403 || status===429 || status>=500){
            setError('Import paused. Check your access and the last submitted SKU before continuing.');
            break;
          }
        }
      }
    } finally {setBusy(false);void client.invalidateQueries({queryKey:['products']});}
  }
  return <>
    <button type="button" className="text-sm font-semibold text-primary" onClick={()=>show(true)}>Import products</button>
    <Dialog open={open} onOpenChange={value=>{if(!busy)show(value);}}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
        <DialogTitle>Import products</DialogTitle>
        <DialogDescription>Use the first worksheet or a UTF-8 CSV with up to 200 new products. Existing SKUs will not be updated.</DialogDescription>
        <div className="flex gap-4 text-sm text-primary underline">
          <button onClick={()=>void sample()}>Excel template</button>
          <a href={'data:text/csv;charset=utf-8,'+encodeURIComponent(productExample.map(row=>row.join(',')).join('\r\n'))} download="products-template.csv">CSV template</a>
        </div>
        <p className="text-sm">Keep the column names. Replace both examples. Required fields are SKU, name, type (PHYSICAL, DIGITAL, SERVICE, SUBSCRIPTION or BUNDLE), currency, listPrice and taxable (yes or no). Add kit components separately.</p>
        <p className="text-sm">Columns can be reordered. Use YYYY-MM-DD for optional sales dates and yes or no for isActive. A blank active flag creates an active product. Correct held rows here and import them separately.</p>
        <input type="file" aria-label="Choose product file" accept=".xlsx,.csv" disabled={busy} onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void read(file);}}/>
        {error && <p role="alert">{error}</p>}
        {!!rows.length && <>
          <p role="status">{ready.length} ready · {rows.filter(row=>row.saved).length} imported · {rows.filter(row=>row.issue).length} need review</p>
          <div className="max-h-72 overflow-auto"><table className="w-full text-sm">
            <thead><tr>{['Row','SKU','Product','Price','Result'].map(label=><th className="p-2 text-start" key={label}>{label}</th>)}</tr></thead>
            <tbody>{rows.map(row=><tr className="border-t" key={row.row}><td>{row.row}</td><td>{row.sku}</td><td>{row.name}</td>
              <td>{row.cells?.currency} {row.cells?.listPrice}</td><td>{row.saved?'Imported':row.issue||'Ready'}
                {row.issue && row.cells && <button type="button" disabled={busy || editing != null}
                  className="ms-2 text-primary underline" onClick={() => setEditing(row.row)}>Repair row {row.row}</button>}
              </td></tr>)}</tbody>
          </table></div>
          {review?.cells && <form key={review.row} className="my-3 space-y-2" onSubmit={event => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            const cells = Object.fromEntries(productFields.map(field => [field, String(values.get(field) ?? '').trim()]));
            setRows(old => repairProduct(old, review.row, cells));
            setEditing(undefined);
          }}>
            <h3 className="font-semibold">Row {review.row} · {review.issue}</h3>
            <div className="grid gap-2 text-sm sm:grid-cols-3">{productFields.map(field =>
              <label key={field}>{field}<input className="block w-full rounded border bg-surface p-1" name={field}
                required={productFields.indexOf(field) < 6} defaultValue={review.cells?.[field]} /></label>)}</div>
            <button type="submit" className="text-primary underline">Recheck row {review.row}</button>
            <button type="button" className="ms-4 underline" onClick={() => setEditing(undefined)}>Cancel</button>
          </form>}
          <button type="button" className="rounded bg-primary p-2 text-on-primary" disabled={busy || editing != null || !ready.length} onClick={()=>void submit()}>Import {ready.length} valid {ready.length === 1 ? 'row' : 'rows'}</button>
        </>}
      </DialogContent>
    </Dialog>
  </>;
}
