'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Decimal } from 'decimal.js';
import { currencyDigits } from '@/lib/currency';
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
type Milestone = { percentage?: string | null; id: string; label: string; trigger: Trigger; amount: string; dueAt: string | null; invoiceId: string | null };
type Schedule = { orderId?: string | null; deliveredAt?: string | null; id: string; acceptedAt: string | null; currency: string; total: string; milestones: Milestone[] };
type Document = { version?: number; approvalRequired?: boolean; id: string; status: string; currency: string; total: string };
type Draft = { originalDate?: string | null; label: string; trigger: Trigger; value: string; date: string };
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
  const viewer = useAuthStore(s => s.userId);
  const path = schedulePath(source, id);
  return useQuery({
    queryKey: ['payment-schedule', tenantId, path, viewer], enabled: !!id, retry: false,
    queryFn: async () => {
      const schedule = await apiClients.finance.get<Schedule | null>(path);
      if (schedule != null && !Array.isArray(schedule.milestones)) {
        throw new Error('Invalid payment schedule.');
      }
      return schedule;
    },
  });
}

function ScheduleForm({ document, plan, onSave, saving }: {
  document: Document; plan?: Schedule; onSave: (body: object) => void; saving: boolean;
}) {
  const percent = !plan || plan.milestones.every(m => m.percentage != null);
  const [rows, setRows] = useState<Draft[]>(() => plan?.milestones.length ? plan.milestones.map(m => ({
    label: m.label, trigger: m.trigger, value: String(percent ? m.percentage : m.amount),
    date: m.dueAt?.slice(0, 10) ?? '', originalDate: m.dueAt,
  })) : initialRows);
  const [mode, setMode] = useState<'percentage' | 'amount'>(percent ? 'percentage' : 'amount');
  const decimals = currencyDigits(document.currency);
  const byPercent = mode === 'percentage';
  const unit = byPercent ? '%' : document.currency;
  const target = new Decimal(byPercent ? '100' : document.total);
  const valid = rows.every(row => /^\d+(?:\.\d+)?$/.test(row.value) && new Decimal(row.value).gt(0) &&
    new Decimal(row.value).dp() <= (byPercent ? 4 : decimals));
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
        ...(row.trigger === 'FIXED_DATE' ? { dueAt: row.originalDate?.slice(0, 10) === row.date ? row.originalDate : new Date(row.date).toISOString() } : {}),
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
          plan ? 'Saving creates a new draft quote. Recheck approval requirements and render the new version before sending.' :
          'Each milestone creates a draft invoice when due. Dates use UTC.'}
      </p>
      <Button type="submit" size="sm" disabled={!sum?.eq(target) || rows.some(row => !row.label.trim())} isLoading={saving}>
        {plan ? 'Save schedule revision' : 'Save schedule'}
      </Button>
    </form>
  );
}

export function ScheduleHistory({ snapshot }: { snapshot: Record<string, unknown> }) {
  function details(value: unknown, label: string) {
    const plan = value as Partial<Schedule> | null;
    if (!Array.isArray(plan?.milestones) || typeof plan.currency !== 'string' || typeof plan.total !== 'string') return null;
    return <div className="mt-2">
      <strong>{label} · {plan.currency} {plan.total}</strong>
      <ol>{plan.milestones.map(m => <li key={m.id} className="break-words">
        {m.label} · {triggers[m.trigger]} · {plan.currency} {m.amount}
        {m.percentage != null && ' (' + m.percentage + '%)'}{m.dueAt && ' · ' + m.dueAt}
      </li>)}</ol>
    </div>;
  }
  if (!snapshot?.previousSchedule || !snapshot.paymentSchedule) return null;
  return <details className="mt-2 text-xs">
    <summary className="cursor-pointer text-primary">Payment schedule changes</summary>
    {details(snapshot.previousSchedule, 'Before')}
    {details(snapshot.paymentSchedule, 'After')}
  </details>;
}

export function PaymentSchedulePanel({ source, document }: { source: Source; document: Document }) {
  const [editing, setEditing] = useState(false);
  const [revision, setRevision] = useState<{ plan: Schedule; version: number }>();
  const [rejected, setRejected] = useState<{ quoteId: string; version: number }>();
  const qc = useQueryClient();
  const query = usePaymentSchedule(source, document.id);
  const schedule = query.isError ? null : query.data;
  const canWrite = useAuthStore(s => s.hasPermission('quotes:update'));
  const canInvoice = useAuthStore(s => s.hasPermission('invoices:create'));
  const canCreate = canWrite && document.status === 'DRAFT';
  const canRead = useAuthStore(s => s.hasPermission('quotes:read'));
  const canRevise = source === 'quotes' && canRead && canWrite && document.version != null &&
    ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(document.status) && schedule &&
    !schedule.orderId && !schedule.acceptedAt && !schedule.deliveredAt && !schedule.milestones.some(m => m.invoiceId);
  const mismatch = schedule && schedule.total != null && (schedule.currency !== document.currency || !new Decimal(schedule.total).eq(document.total));
  const path = schedulePath(source, document.id);
  const mutation = useMutation({
    mutationFn: ({ run, body, patch }: { run: boolean; body?: object; patch?: boolean }) =>
      patch ? apiClients.finance.patch<Schedule>(path, body) :
        apiClients.finance.post<Schedule>(run ? path + '/run' : path, body ?? {}),
    onSuccess: async () => {
      setEditing(false);
      setRevision(undefined);
      await Promise.all(['payment-schedule', 'invoices', 'quotes'].map(key => qc.invalidateQueries({ queryKey: [key] })));
    },
    onError: (error: Error & { response?: { status?: number } }) => {
      if (revision && (error.response?.status === 409 || error.response?.status === 412)) {
        // A schedule refresh can finish before the quote refresh, or the latter can fail.
        setRejected({ quoteId: document.id, version: revision.version });
      }
      void query.refetch();
      if (revision) void qc.invalidateQueries({ queryKey: ['quotes'] });
    },
  });
  const waitingForQuote = rejected?.quoteId === document.id && rejected.version === document.version;
  const outdated = revision && (revision.version !== document.version || revision.plan.id !== schedule?.id);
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
        ) : canRevise && schedule ? (
          <Button variant="secondary" size="sm" disabled={mutation.isPending || (!revision && (waitingForQuote || query.isFetching))} onClick={() => {
            mutation.reset();
            setRevision(revision ? undefined : { plan: schedule, version: document.version! });
          }}>{revision ? 'Cancel revision' : 'Revise milestones'}</Button>
        ) : canRun && (
          <Button size="sm" isLoading={mutation.isPending} onClick={() => mutation.mutate({ run: true })}>
            Invoice due milestones
          </Button>
        )}
      </div>
      {query.isError && <p role="alert" className="text-error">Could not load the payment schedule.</p>}
      {mismatch && schedule && <p role="alert" className="mt-2 text-error">
        Schedule total {schedule.currency} {schedule.total} differs from {document.currency} {document.total}.
        {canRevise && ' Revise milestones before release.'}
      </p>}
      {waitingForQuote ? <p role="alert">The quote changed. Your edits were not saved. Refresh the page and review the latest terms.</p>
        : revision && canRevise && (outdated
        ? <p role="alert">The quote changed. Cancel this revision and review the latest terms.</p>
        : <ScheduleForm document={document} plan={revision.plan} saving={mutation.isPending}
            onSave={body => mutation.mutate({ run: false, patch: true,
              body: { ...body, scheduleId: revision.plan.id, expectedVersion: revision.version } })} />)}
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
      ) : editing && canCreate && !query.isError && <ScheduleForm document={document} saving={mutation.isPending}
        onSave={body => mutation.mutate({ run: false, body })} />}
      {mutation.error && !waitingForQuote && !(outdated && canRevise) &&
        <p role="alert" className="mt-2 text-error">{mutation.error.message}</p>}
    </section>
  );
}
