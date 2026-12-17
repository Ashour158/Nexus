'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Decimal } from 'decimal.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { apiClients } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAuthStore } from '@/stores/auth.store';

const triggers = {
  ON_ACCEPTANCE: 'On acceptance',
  ON_DELIVERY: 'On delivery',
  NET_30_ACCEPTANCE: '30 days after acceptance',
  FIXED_DATE: 'Specific date',
};
type Trigger = keyof typeof triggers;
type Source = 'quotes' | 'orders';
type Milestone = { id: string; label: string; trigger: Trigger; amount: string; dueAt: string | null; invoiceId: string | null };
type Schedule = { id: string; acceptedAt: string | null; currency: string; total: string; milestones: Milestone[] };
type Document = { id: string; status: string; currency: string; total: string };
type Draft = { label: string; trigger: Trigger; value: string; date: string };
const initialRows: Draft[] = [
  { label: 'Deposit', trigger: 'ON_ACCEPTANCE', value: '50', date: '' },
  { label: 'Delivery', trigger: 'ON_DELIVERY', value: '50', date: '' },
];
const selectStyle = 'h-10 rounded-lg border border-outline-variant bg-surface px-2 text-sm text-on-surface';

function schedulePath(source: Source, id: string) {
  return '/' + source + '/' + encodeURIComponent(id) + '/payment-schedule';
}

export function usePaymentSchedule(source: Source, id: string) {
  const tenantId = useAuthStore(s => s.tenantId);
  const path = schedulePath(source, id);
  return useQuery({
    queryKey: ['payment-schedule', tenantId, path], enabled: !!id, retry: false,
    queryFn: async () => {
      const schedule = await apiClients.finance.get<Schedule | null>(path);
      if (schedule != null && !Array.isArray(schedule.milestones)) {
        throw new Error('Invalid payment schedule.');
      }
      return schedule;
    },
  });
}

function ScheduleForm({ document, onSave, saving }: {
  document: Document; onSave: (body: unknown) => void; saving: boolean;
}) {
  const [rows, setRows] = useState(initialRows);
  const [mode, setMode] = useState<'percentage' | 'amount'>('percentage');
  const byPercent = mode === 'percentage';
  const unit = byPercent ? '%' : document.currency;
  const target = new Decimal(byPercent ? '100' : document.total);
  const valid = rows.every(row => /^\d+(?:\.\d+)?$/.test(row.value) && new Decimal(row.value).gt(0) &&
    new Decimal(row.value).dp() <= (byPercent ? 4 : 2));
  const sum = valid ? rows.reduce((acc, row) => acc.plus(row.value), new Decimal(0)) : null;
  function change(index: number, delta: Partial<Draft>) {
    setRows(rows.map((row, i) => i === index ? { ...row, ...delta } : row));
  }
  return (
    <form className="mt-3 space-y-3" onSubmit={e => {
      e.preventDefault();
      if (!sum?.eq(target) || saving) return;
      onSave({ milestones: rows.map(row => ({
        label: row.label.trim(), trigger: row.trigger, [mode]: row.value,
        ...(row.trigger === 'FIXED_DATE' ? { dueAt: new Date(row.date).toISOString() } : {}),
      })) });
    }}>
      <fieldset className="space-y-2" disabled={saving}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-2">
            Split by
            <select className={selectStyle} value={mode} onChange={e => {
              setMode(e.target.value as typeof mode);
              setRows(rows.map(row => ({ ...row, value: '' })));
            }}>
              <option value="percentage">Percentage</option><option value="amount">Fixed amount</option>
            </select>
          </label>
          <output className="font-medium tabular-nums">
            {sum ? sum.toString() : '—'} / {target.toString()} {unit}
          </output>
        </div>
        {rows.map((row, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2 border-t border-outline-variant pt-2">
            <Input className="min-w-32 flex-1" required maxLength={160} aria-label={'Milestone ' + (i + 1)}
              value={row.label} placeholder="Milestone name" onChange={e => change(i, { label: e.target.value })} />
            <select className={selectStyle} aria-label={'Trigger ' + (i + 1)} value={row.trigger}
              onChange={e => change(i, { trigger: e.target.value as Trigger })}>
              {Object.entries(triggers).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
            </select>
            {row.trigger === 'FIXED_DATE' && (
              <Input className="w-40" required type="date" aria-label={'Due date (UTC) ' + (i + 1)}
                value={row.date} onChange={e => change(i, { date: e.target.value })} />
            )}
            <Input className="w-28 text-end tabular-nums" required inputMode="decimal" placeholder={unit}
              aria-label={unit + ' share ' + (i + 1)} value={row.value} onChange={e => change(i, { value: e.target.value })} />
            <Button variant="ghost" size="sm" aria-label={'Remove milestone ' + (i + 1)} disabled={rows.length === 1}
              onClick={() => setRows(rows.filter((_, n) => i !== n))}><Trash2 size={15} /></Button>
          </div>
        ))}
        <Button size="sm" variant="secondary" disabled={rows.length >= 100}
          onClick={() => setRows([...rows, { label: '', trigger: 'NET_30_ACCEPTANCE', value: '', date: '' }])}>
          <Plus size={15} /> Add milestone
        </Button>
      </fieldset>
      <p className="text-xs text-on-surface-variant" role="status">
        {!valid ? 'Enter a positive share for each milestone.' : !sum?.eq(target) ?
          'Shares must add up to ' + target.toString() + ' ' + unit + '.' :
          'Saving locks the schedule. Each milestone creates a draft invoice when due. Dates use UTC.'}
      </p>
      <Button type="submit" size="sm" disabled={!sum?.eq(target) || rows.some(row => !row.label.trim())} isLoading={saving}>
        Save schedule
      </Button>
    </form>
  );
}

export function PaymentSchedulePanel({ source, document }: { source: Source; document: Document }) {
  const [editing, setEditing] = useState(false);
  const qc = useQueryClient();
  const query = usePaymentSchedule(source, document.id);
  const schedule = query.data;
  const canWrite = useAuthStore(s => s.hasPermission('quotes:update'));
  const canInvoice = useAuthStore(s => s.hasPermission('invoices:create'));
  const canCreate = canWrite && ['DRAFT', 'PENDING_APPROVAL'].includes(document.status);
  const path = schedulePath(source, document.id);
  const mutation = useMutation({
    mutationFn: ({ run, body }: { run: boolean; body?: unknown }) =>
      apiClients.finance.post<Schedule>(run ? path + '/run' : path, body ?? {}),
    onSuccess: async () => {
      setEditing(false);
      await Promise.all(['payment-schedule', 'invoices'].map(key => qc.invalidateQueries({ queryKey: [key] })));
    },
    onError: () => { void query.refetch(); },
  });
  if (query.isLoading || (!query.isError && !schedule && !canCreate)) return null;
  const canRun = canInvoice && source === 'orders' && schedule?.acceptedAt &&
    ['CONFIRMED', 'FULFILLING', 'FULFILLED'].includes(document.status) &&
    schedule.milestones.some(m => !m.invoiceId && m.dueAt && Date.parse(m.dueAt) <= Date.now());
  return (
    <section className="rounded-lg border border-outline-variant bg-surface p-4 text-sm text-on-surface">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Payment schedule</h2>
        {query.isError ? (
          <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>Retry schedule</Button>
        ) : !schedule && canCreate ? (
          <Button variant="secondary" size="sm" onClick={() => { mutation.reset(); setEditing(!editing); }} disabled={mutation.isPending}>
            {editing ? 'Cancel' : 'Split into milestones'}
          </Button>
        ) : canRun && (
          <Button size="sm" isLoading={mutation.isPending} onClick={() => mutation.mutate({ run: true })}>
            Invoice due milestones
          </Button>
        )}
      </div>
      {query.isError && <p role="alert" className="text-error">Could not load the payment schedule.</p>}
      {schedule ? (
        <ul className="mt-2 divide-y divide-outline-variant">
          {schedule.milestones.map(m => (
            <li key={m.id} className="flex flex-wrap items-baseline gap-x-5 gap-y-1 py-2">
              <span className="min-w-32 flex-1 font-medium">{m.label}</span>
              <span className="text-on-surface-variant">{triggers[m.trigger]}{m.dueAt && ' · ' + m.dueAt.slice(0, 10)}</span>
              <span className="w-32 text-end tabular-nums">{schedule.currency} {m.amount}</span>
              {m.invoiceId ? <Link className="w-24 text-end text-primary underline" href={'/invoices/' + m.invoiceId}>View invoice</Link>
                : <span className="w-24 text-end text-on-surface-variant">Pending</span>}
            </li>
          ))}
        </ul>
      ) : editing && <ScheduleForm document={document} saving={mutation.isPending}
        onSave={body => mutation.mutate({ run: false, body })} />}
      {mutation.error && <p role="alert" className="mt-2 text-error">{mutation.error.message}</p>}
    </section>
  );
}
