'use client';

import { useEffect, useState } from 'react';
import { ArrowUp, ArrowDown, Columns3 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useAuthStore } from '@/stores/auth.store';
import type { CustomField } from '@/hooks/use-custom-modules';
import { ColumnViews } from './column-views';
import { useWorkspaceLabel } from '@/components/layout/navigation-locale';

// A preference can only select field identities from this request's catalog.
// Never use a cached API name, label or value when rendering a record.
export function resolveColumns(fields: CustomField[], preference: unknown) {
  const catalog = new Map(fields.map(field => [field.id, field]));
  const selected: CustomField[] = [];
  if (Array.isArray(preference)) {
    for (const id of preference) {
      const field = catalog.get(id);
      if (field) {
        selected.push(field);
        catalog.delete(id);
      }
    }
  }
  return selected.length ? selected : fields.slice(0, 4);
}

export function useRecordColumns(moduleId: string | undefined, fields: CustomField[]) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const key = tenant && user && moduleId
    ? 'nexus.module-columns.v1.' + JSON.stringify([tenant, user, moduleId]) : null;
  const [choice, setChoice] = useState<{ key: string; ids: unknown }>();
  const [temporary, setTemporary] = useState(false);
  useEffect(() => {
    setTemporary(false);
    if (!key) return;
    try {
      setChoice({ key, ids: JSON.parse(localStorage.getItem(key) ?? 'null') });
    } catch {
      setChoice({ key, ids: null });
    }
  }, [key]);

  const columns = resolveColumns(fields, choice?.key === key ? choice?.ids : null);
  function apply(ids: string[] | null) {
    if (!key) return;
    setChoice({ key, ids });
    try {
      if (ids) localStorage.setItem(key, JSON.stringify(ids));
      else localStorage.removeItem(key);
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }
  const [openKey, setOpenKey] = useState<string>();
  const label = useWorkspaceLabel();
  const picker = key && moduleId && fields.length > 0 ? (
    <>
      <ColumnPicker key={JSON.stringify([key, fields.map(f => f.id)])}
        columns={columns} fields={fields} apply={apply} />
      <Button variant="secondary" onClick={() => setOpenKey(key)}>{label('Saved views')}</Button>
      {openKey === key && <ColumnViews key={key} moduleId={moduleId} fields={fields}
        columns={columns} apply={apply} close={() => setOpenKey(undefined)} />}
      {temporary && <span role="status" className="text-xs">Column changes apply to this page only. Browser storage is unavailable.</span>}
    </>
  ) : null;
  return { columns, picker };
}

function ColumnPicker({ fields, columns, apply }: {
  fields: CustomField[];
  columns: CustomField[];
  apply: (ids: string[] | null) => void;
}) {
  const [draft, setDraft] = useState<string[] | null>(null);
  const [query, setQuery] = useState('');
  const ids = draft ?? [];
  const selected = new Set(ids);
  const available = fields.filter(field => !selected.has(field.id));
  const catalog = new Map(fields.map(field => [field.id, field]));
  const ordered = [...ids.map(id => catalog.get(id)!), ...available];
  const filtered = ordered.filter(field => field.label.toLowerCase().includes(query.trim().toLowerCase()));
  function move(index: number, offset: number) {
    const next = [...ids];
    const [id] = next.splice(index, 1);
    next.splice(index + offset, 0, id!);
    setDraft(next);
  }

  return <>
    <Button variant="secondary" onClick={() => { setQuery(''); setDraft(columns.map(f => f.id)); }}>
      <Columns3 className="h-4 w-4" aria-hidden="true" /> Columns
    </Button>
    <Modal open={draft !== null} onClose={() => setDraft(null)} title="Choose columns">
      <p className="text-sm text-on-surface-variant">Your selection applies to this module in this browser. The first column opens active records.</p>
      <input className="my-3 w-full rounded border bg-surface p-2 text-sm" aria-label="Find a column" placeholder="Find a column"
        value={query} onChange={e => setQuery(e.target.value)} />
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span aria-live="polite">{ids.length} of {fields.length} selected</span>
        <Button size="sm" variant="ghost" onClick={() => setDraft(ordered.map(f => f.id))}>Select all columns</Button>
      </div>
      <ul className="my-2 max-h-[40dvh] divide-y overflow-y-auto">
        {filtered.map(field => {
          const i = ids.indexOf(field.id);
          return <li key={field.id} className="flex min-h-10 items-center gap-1">
            <label className="flex min-w-0 flex-1 items-center gap-2 break-words py-1 text-sm">
              <input type="checkbox" checked={i >= 0} disabled={i >= 0 && ids.length === 1}
                onChange={() => setDraft(i < 0 ? [...ids, field.id] : ids.filter(id => id !== field.id))} />
              {field.label}
            </label>
            {i >= 0 && <>
              <span className="text-xs tabular-nums">{i + 1}</span>
              <Button variant="ghost" size="sm" aria-label={'Move ' + field.label + ' up'} disabled={i === 0} onClick={() => move(i, -1)}>
                <ArrowUp className="h-4 w-4" />
              </Button>
              <Button variant="ghost" size="sm" aria-label={'Move ' + field.label + ' down'} disabled={i === ids.length - 1} onClick={() => move(i, 1)}>
                <ArrowDown className="h-4 w-4" />
              </Button>
            </>}
          </li>;
        })}
      </ul>
      {!filtered.length && <p role="status">No matching columns</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={() => { apply(null); setDraft(null); }}>Reset to default</Button>
        <Button variant="secondary" onClick={() => setDraft(null)}>Cancel</Button>
        <Button onClick={() => { apply(ids); setDraft(null); }}>Apply columns</Button>
      </div>
    </Modal>
  </>;
}
