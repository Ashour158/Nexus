import { useState } from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { exportWord, parseLayout, serialize, type Section } from './quote-layout';

const sample: Record<string, string> = {
  quoteNumber: 'Q-1024', name: 'Annual support', currency: 'USD', subtotal: '1,000', total: '1,050',
  paymentTerms: 'Net 30', terms: 'Delivery within 10 working days.', expiresAt: '30 Jun', notes: 'Thank you.',
  version: '1', validUntil: '30 Jun', taxAmount: '50', discountAmount: '0',
};

function sampleText(text: string) {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (tag, field) => sample[field] ?? tag);
}

function TableEditor({ rows, preview, change }: {
  rows: string[][];
  preview: boolean;
  change: (rows: string[][]) => void;
}) {
  const columns = rows[0]!.length;
  return <div className="overflow-x-auto">
    <table className="w-full border-collapse text-sm"><tbody>
      {rows.map((row, r) => <tr key={r}>
        {row.map((cell, c) => <td key={c} className="border border-outline-variant p-1">
          {preview ? sampleText(cell) : <input className="w-full min-w-24 bg-surface p-1"
            aria-label={`Row ${r+1} column ${c+1}`} value={cell}
            onChange={event => change(rows.map((old, i) => i === r ?
              old.map((value,j) => j === c ? event.target.value : value) : old))}/>}
        </td>)}
        {!preview && <td><button type="button" className="p-1 text-error" disabled={rows.length === 1}
          aria-label={`Remove row ${r+1}`} onClick={() => change(rows.filter((_,i) => i !== r))}><Trash2 size={14}/></button></td>}
      </tr>)}
    </tbody></table>
    {!preview && <div className="flex gap-3 py-2 text-xs text-primary">
      <button type="button" disabled={rows.length >= 30} onClick={() => change([...rows, rows[0]!.map(() => '')])}>Add row</button>
      <button type="button" disabled={columns >= 8} onClick={() => change(rows.map(row => [...row, '']))}>Add column</button>
      <button type="button" disabled={columns <= 1} onClick={() => change(rows.map(row => row.slice(0,-1)))}>Remove last column</button>
    </div>}
  </div>;
}

export function LayoutDesigner({ body, language, change }: { body: string; language: string; change: (body: string) => void }) {
  const [error, setError] = useState('');
  function download() {
    try {
      const data = exportWord(body, language);
      const link = document.createElement('a');
      link.download = 'quote-layout.docx';
      link.href = URL.createObjectURL(new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      setError('');
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not export this layout.'); }
  }
  const [preview, setPreview] = useState(false);
  const sections = parseLayout(body);
  if (!sections) return <p>Use the HTML editor below for this custom layout.</p>;
  function move(index: number, target: number) {
    const copy = [...sections!];
    const [item] = copy.splice(index, 1);
    copy.splice(target, 0, item!);
    change(serialize(copy));
  }
  const control = 'rounded p-1 text-primary hover:bg-surface-container disabled:opacity-30';
  return <section aria-label="Quote layout" className="space-y-2">
    <div className="flex justify-between items-center">
      <h3 className="font-bold">{preview ? 'Preview with sample data' : 'Document layout'}</h3>
      <button type="button" className={control} onClick={() => setPreview(!preview)}>{preview ? 'Edit layout' : 'Preview'}</button>
    </div>
    <div dir={language === 'ar' ? 'rtl' : 'ltr'} className="space-y-3 rounded-md border border-outline-variant p-3">
      {sections.map(({ kind, text, rows }, i) => {
        const style = kind === 'h1' ? 'text-xl font-bold' : kind === 'h2' ? 'text-lg font-semibold' : 'text-sm';
        const update = (item: Section) => change(serialize(sections.map((old, j) => j === i ? item : old)));
        if (preview && rows) return <TableEditor key={i} rows={rows} preview change={()=>{}} />;
        if (preview) return <p key={i} className={style + ' break-words'}>{kind === 'products' ? '• Support × 1 · USD 1,000' :
          text.replace(/\{\{\s*(\w+)\s*\}\}/g, (tag, field) => sample[field] ?? tag)}</p>;
        return <div key={i} className="space-y-1">
          <div className="flex flex-wrap items-center gap-1 text-xs">
            {rows ? <strong>Table</strong> : kind === 'products' ? <strong>Products and quantities</strong> : <>
              <select aria-label={'Style ' + (i+1)} className="bg-surface" value={kind}
                onChange={e => update({ kind: e.target.value as Section['kind'], text })}>
                <option value="p">Paragraph</option><option value="h1">Title</option><option value="h2">Heading</option>
              </select>
              <select value="" aria-label={'Append field ' + (i+1)} className="bg-surface"
                onChange={e => update({ kind, text: text + (text ? ' ' : '') + '{{' + e.target.value + '}}' })}>
                <option value="" disabled>+ Field</option>
                {Object.keys(sample).map(field => <option key={field}>{field}</option>)}
              </select>
            </>}
            <button type="button" aria-label={'Move up ' + (i+1)} className={control + ' ms-auto'} disabled={!i} onClick={() => move(i,i-1)}><ArrowUp size={15}/></button>
            <button type="button" aria-label={'Move down ' + (i+1)} className={control} disabled={i === sections.length-1} onClick={() => move(i,i+1)}><ArrowDown size={15}/></button>
            <button type="button" aria-label={'Remove section ' + (i+1)} className={control} onClick={() => change(serialize(sections.filter((_, j) => j !== i)))}><Trash2 size={15}/></button>
          </div>
          {rows ? <TableEditor rows={rows} preview={false} change={next => update({ kind, text, rows: next })}/> :
          kind !== 'products' && <textarea className={'w-full rounded border border-outline-variant bg-surface px-2 ' + style}
            rows={text.length > 45 ? 3 : 1} aria-label={'Section ' + (i+1)} value={text} onChange={e => update({ kind, text: e.target.value })} />}
        </div>;
      })}
    </div>
    {!preview && <div className="flex flex-wrap gap-2 text-sm">
      <button type="button" className={control} onClick={() => change(serialize([...sections, { kind: 'p', text: '' }]))}>+ Add section</button>
      <button type="button" className={control} onClick={() => change(serialize([...sections, { kind: 'table', text: '',
        rows: [['Subtotal', '{{currency}} {{subtotal}}'], ['Tax', '{{currency}} {{taxAmount}}'], ['Total', '{{currency}} {{total}}']] }]))}>+ Table</button>
      <button type="button" className={control} disabled={body.includes('{{lineItems}}')} onClick={() => change(body + '{{lineItems}}')}>+ Product list</button>
    </div>}
    <button type="button" className={control} onClick={download}>Download editable Word layout</button>
    <p className="text-xs text-on-surface-variant">Edit headings, text and tables in Word, then import the DOCX above. Keep the field markers intact. Preview uses sample values.</p>
    {error && <p role="alert">{error}</p>}
  </section>;
}
