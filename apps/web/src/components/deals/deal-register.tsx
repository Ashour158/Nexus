'use client';

import { memberLabel } from '@/lib/member-label';
import { useQueryClient } from '@tanstack/react-query';
import { currencyDigits } from '@/lib/currency';
import { useDealHandoff } from '@/components/deals/deal-handoff';
import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import type { Deal, Stage } from '@nexus/shared-types';
import { ArrowRightLeft, Columns2, Pencil, Rows3, Trash2, X } from 'lucide-react';
import { useDealContext } from './use-deal-context';
import { useDealTerms, useTerm } from '@/hooks/use-terms';
import { useDeleteDeal, useMoveDeal, useQuickUpdateDeal } from '@/hooks/use-deals';
import { useStages } from '@/hooks/use-pipelines';
import { evidenceLabel, requirements } from './stage-requirements';
import { useLossReason } from './loss-reason';
import { useConfirm } from '@/hooks/use-confirm';
import { useAuthStore } from '@/stores/auth.store';
import type { UserRef } from '@/hooks/use-users';
import { formatCurrency, parseDecimal } from '@/lib/format';
import { notify } from '@/lib/toast';
import { CompanyMark, OwnerMark } from './record-marks';
import { dealTotals } from './deal-totals';
import { closeLabel, closeDateFor, registerRecord, statusOptions, type RegisterRecord, type RegisterSort } from './register-data';

const dialColors = ['#b3773b', '#4384d5', '#9862c3', '#17967d'];

type Option = { label: string; value: string };

function Picker({ label, options, value, onChange, children, disabled }: {
  label: string; options: Option[]; value: string; onChange: (s: string) => void;
  children: ReactNode; disabled?: boolean;
}) {
  const uiLabel = useWorkspaceLabel();
  return (
    <span className="reg-picker" title={label}>
      {children}
      {!disabled && options.length > 0 && (
        <select aria-label={label} value={value} onChange={e => onChange(e.target.value)}>
          {!options.some(opt => opt.value === value) && <option disabled value={value}>{uiLabel("Select…")}</option>}
          {options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </select>
      )}
    </span>
  );
}

function StageCell({ row, move }: { row: RegisterRecord; move?: (stage: Stage) => void }) {
  // Dashboard results may span pipelines. useStages shares a query per pipeline.
  const { data = [] } = useStages(row.pipelineId);
  const stages = [...data].sort((a, b) => a.order - b.order);
  const index = stages.findIndex(s => s.id === row.stageId);
  const stage = stages[index] ?? row.stage;
  const color = stage?.color || dialColors[index % dialColors.length] || 'currentColor';
  const progress = index >= 0 ? Math.round(100 * (index + 1) / stages.length) : 0;
  return (
    <Picker label={move ? 'Stage for ' + row.name : 'Stage'} disabled={!move} value={row.stageId}
      options={stages.map(s => ({ label: s.name, value: s.id }))} onChange={v => { const target = stages.find(s => s.id === v); if (target) move?.(target); }}>
      {stage && <span aria-hidden="true" className="reg-dial" style={{ color, backgroundImage: 'conic-gradient(currentColor ' + progress + '%, transparent 0)' }} />}
      {stage?.name || '—'}
    </Picker>
  );
}

function EditField({ type, label, value, save, children, disabled }: {
  type: 'text' | 'date' | 'number'; label: string; value: string; save: (value: string) => void;
  children: ReactNode; disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  if (disabled) return <>{children}</>;
  if (!editing) return (
    <button type="button" className="reg-edit" title={label} aria-label={label} onClick={() => setEditing(true)}>
      {children}
    </button>
  );
  return (
    <input type={type} aria-label={label} defaultValue={value} className="reg-field" autoFocus
      maxLength={type === 'text' ? 200 : undefined} min={type === 'number' ? 0 : undefined}
      step={type === 'number' ? '0.01' : undefined} required
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
        if (e.key === 'Escape') { e.currentTarget.value = value; e.currentTarget.blur(); }
      }}
      onBlur={e => {
        const draft = e.target.value.trim();
        if (draft !== value) {
          if (draft && e.target.validity.valid) save(draft);
          else notify.error('Change not saved', e.target.validationMessage || 'Enter a valid value.');
        }
        setEditing(false);
      }} />
  );
}

type Props = {
  today?: string;
  deals: Deal[];
  allMatches?: Deal[];
  owners: UserRef[];
  visible: string[];
  editable: boolean;
  sortBy: RegisterSort;
  ascending: boolean;
  sort: (key: RegisterSort) => void;
  showStatus: boolean;
  page: number;
  setPage: (n: number) => void;
  total: number;
  pageSize: number;
  compact: boolean;
  setCompact: (v: boolean) => void;
};

function Compare({ records }: { records: RegisterRecord[] }) {
  const uiLabel = useWorkspaceLabel();
  const rows: Array<[string, (row: RegisterRecord) => ReactNode]> = [
    ['Account', r => r.company || '—'],
    ['Deal', r => <Link href={'/deals/' + r.id}>{r.name}</Link>],
    ['Stage', r => <StageCell row={r} />],
    ['Value', r => formatCurrency(r.amount, r.currency)],
    ['Close date', r => closeLabel(closeDateFor(r), false).text],
    ['Next step', r => r.step || '—'],
    ['Owner', r => r.rep || '—'],
    ['Status', r => statusOptions[r.status]],
  ];
  return (
    <table className="reg-compare" aria-label={uiLabel("Deal comparison")}>
      <tbody>
        {rows.map(([label, render]) => (
          <tr key={label}><th scope="row">{label}</th>{records.map(r => <td key={r.id}>{render(r)}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

export function DealRegister({ today, deals, allMatches, owners, visible, editable, sortBy, ascending, sort, showStatus,
  page, setPage, total, pageSize, compact, setCompact }: Props) {
  const uiLabel = useWorkspaceLabel();
  const { plural, singular } = useDealTerms();
  const many = plural.toLowerCase();
  const account = useTerm('termAccounts', 'Accounts').replace(/s$/i, '');
  const [ids, setIds] = useState<Set<string>>(new Set());
  const [compare, setCompare] = useState(false);
  const [busy, setBusy] = useState(false);
  const { confirm, ConfirmDialog } = useConfirm();
  const update = useQuickUpdateDeal();
  const move = useMoveDeal();
  const lossPrompt = useLossReason();
  const handoff = useDealHandoff();
  const queryClient = useQueryClient();
  const token = useAuthStore(s => s.accessToken);
  const remove = useDeleteDeal();
  const deletable = useAuthStore(s => s.hasPermission('deals:delete')) || process.env.NODE_ENV === 'development';
  const { accounts, steps, scheduled, complete, accountsLoaded } = useDealContext(deals);
  const records = deals.map(d => {
    const row = registerRecord(d, accounts, owners, steps);
    if (!row.step && complete && !scheduled.has(d.id)) row.step = 'Activities unavailable';
    if (!row.company && d.accountId && accountsLoaded) row.company = 'Account unavailable';
    return row;
  });
  const selected = records.filter(r => ids.has(r.id));
  const count = selected.length;
  const samePipeline = selected.every(r => r.pipelineId === selected[0]?.pipelineId);
  const { data: targets = [] } = useStages(samePipeline ? selected[0]?.pipelineId : null);
  const comparing = compare && count === 2;
  const ownerOptions = owners.map(u => ({ label: memberLabel(u), value: u.id }));
  async function assignSelected(toUserId: string) {
    if (!toUserId || busy || !editable) return;
    const person = ownerOptions.find(o => o.value === toUserId);
    if (!person || !await confirm({title: 'Reassign selected deals',
      message: 'Assign ' + count + ' deals to ' + person.label + '? Linked companies stay with their current owners. Confirm account access separately. Changed owners may need a new approval.',
      danger: false, confirmLabel: 'Reassign'})) return;
    setBusy(true);
    try {
      const response = await fetch('/api/crm/bulk/reassign', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
        body: JSON.stringify({ entityType: 'deal', ids: selected.map(row => row.id), toUserId }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error?.message ?? 'Transfer rejected');
      const { results, unchanged, skipped } = result.data;
      const message = results.deals + ' changed, ' + (unchanged?.deals ?? 0) + ' unchanged';
      setIds(new Set(skipped.map((issue: { id: string }) => issue.id)));
      if (skipped.length) notify.error(message, 'Review the selected deals before retrying.');
      else notify.success(message);
      await queryClient.invalidateQueries({ queryKey: ['deals'] });
    } catch (e) {
      notify.error('Check ownership before retrying', e instanceof Error ? e.message : 'Transfer unconfirmed');
    } finally { setBusy(false); }
  }
  const money = new Set(records.map(r => r.currency)).size === 1 ? records[0]?.currency : undefined;
  const pageCount = Math.ceil(total / pageSize);
  const show = (key: string) => visible.includes(key);

  const choose = (id: string) => {
    const next = new Set(ids);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setIds(next);
  };

  async function bulk(stage?: Stage, loss?: { reason: string; detail?: string }) {
    const changes = stage ? selected.filter(row => row.stageId !== stage.id) : selected;
    if (!changes.length) return;
    const qty = changes.length + (changes.length === 1 ? ' ' + singular : ' ' + many);
    if (stage?.isLost && !loss) {
      lossPrompt.request(stage, changes.length, value => void bulk(stage, value));
      return;
    }
    const accepted = loss || (stage
      ? await confirm({ title: 'Move stage', message: 'Move ' + qty + ' to ' + stage.name + '?' +
          (requirements(stage).length ? ' Required fields · ' + requirements(stage).map(evidenceLabel).join(', ') + '.' : '') +
          (!stage.isWon && changes.some(row => row.status === 'WON' || row.status === 'LOST')
            ? ' Closed deals will reopen and previous wins and commissions will be reconciled.' : ''), danger: false, confirmLabel: 'Move' })
      : await confirm('Delete ' + qty + '?', 'Delete deals'));
    if (!accepted) return;
    setBusy(true);
    const failures = new Set<string>();
    // Each optimistic mutation snapshots the same cache. Serialize to avoid
    // rolling back a successful move when a later deal fails validation.
    try {
      for (const { id } of changes) {
        try {
          if (stage) await move.mutateAsync({ id, stageId: stage.id, loss });
          else await remove.mutateAsync(id);
        } catch { failures.add(id); }
      }
      setIds(failures);
      setCompare(false);
    } finally { setBusy(false); }
  }

  const sorted = (key: RegisterSort) => sortBy !== key ? 'none' : ascending ? 'ascending' : 'descending';
  const arrow = (key: RegisterSort) => sortBy === key ? (ascending ? ' ↑' : ' ↓') : '';
  return (
    <>
      {lossPrompt.dialog}
      {handoff.dialog}
      {count > 0 && (
        <div className="reg-selection">
          <button type="button" aria-label={uiLabel("Clear selection")} className="reg-tool" disabled={busy}
            onClick={() => { setIds(new Set()); setCompare(false); }}><X size={15} /></button>
          <strong aria-live="polite">{count} {uiLabel("selected ·")} {dealTotals(selected)}</strong>
          <div className="reg-spacer" />
          {deletable && (
            <button type="button" className="reg-tool text-error" disabled={busy} onClick={() => void bulk()} aria-label={uiLabel('Delete selected ' + many)} title={uiLabel('Delete selected ' + many)}>
              <Trash2 size={15} />
            </button>
          )}
          {editable && <Picker value="" label="Reassign selected deals" disabled={busy}
            options={ownerOptions} onChange={owner => void assignSelected(owner)}>{uiLabel('Reassign')}</Picker>}
          {editable && (samePipeline ? (
            <Picker value="" label={uiLabel('Move selected ' + many)} disabled={busy}
              options={targets.map(s => ({ value: s.id, label: s.name }))}
              onChange={id => { const target = targets.find(s => s.id === id); if (target) void bulk(target); }}>
              <ArrowRightLeft size={15} /> {uiLabel("Move stage")}
            </Picker>
          ) : <small>{uiLabel("Move deals within one pipeline")}</small>)}
          {count === 2 && (
            <button className="reg-primary" type="button" onClick={() => setCompare(!compare)}>
              <Columns2 size={15} /> {uiLabel(comparing ? 'Back to ' + many : 'Compare')}
            </button>
          )}
        </div>
      )}
      {comparing ? <Compare records={selected} /> : (
        <table className="reg-table" aria-label={uiLabel("Deals")} data-compact={compact}>
          <thead>
            <tr>
              <th className="reg-check" scope="col"><input type="checkbox" aria-label={uiLabel("Select all deals on this page")}
                checked={count === records.length && count > 0} disabled={busy || !records.length}
                ref={node => { if (node) node.indeterminate = count > 0 && count < records.length; }}
                onChange={e => setIds(new Set(e.target.checked ? records.map(d => d.id) : []))} /></th>
              <th className="reg-account" scope="col">{show('account') ? uiLabel(account) + ' / ' + uiLabel(singular) : uiLabel(singular[0]?.toUpperCase() + singular.slice(1))}</th>
              {show('stage') && <th className="reg-stage" scope="col">{uiLabel("Stage")}</th>}
              {show('amount') && <th className="reg-value" scope="col" aria-sort={sorted('amount')}>
                {records.some(r => r.amount != null) ? <button onClick={() => sort('amount')}>{uiLabel("Value")}{money ? ' (' + money + ')' : ''}{arrow('amount')}</button> : uiLabel('Value')}
              </th>}
              {show('expectedCloseDate') && <th className="reg-date" scope="col" aria-sort={sorted('expectedCloseDate')}>
                <button onClick={() => sort('expectedCloseDate')}>{uiLabel("Close date")}{arrow('expectedCloseDate')}</button>
              </th>}
              {show('nextStep') && <th className="reg-step" scope="col">{uiLabel("Next step")}</th>}
              {showStatus && show('status') && <th className="reg-status" scope="col">{uiLabel("Status")}</th>}
              {show('owner') && <th className="reg-owner" scope="col">{uiLabel("Owner")}</th>}
            </tr>
          </thead>
          <tbody>
            {records.map(r => {
              const date = closeLabel(closeDateFor(r), r.status === 'OPEN', today);
              const company = show('account') ? r.company : '';
              const disabled = !editable || busy || update.isPending;
              const patch = (data: Parameters<typeof update.mutate>[0]['data']) => update.mutate({ id: r.id, data: { ...data, version: r.version } });
              return (
                <tr key={r.id} data-selected={ids.has(r.id)}>
                  <td className="reg-check"><input type="checkbox" checked={ids.has(r.id)} disabled={busy}
                    aria-label={'Select ' + r.name} onChange={() => choose(r.id)} /></td>
                  <td className="reg-account">
                    <div className="reg-identity">
                      <CompanyMark name={company || r.name} />
                      <div>
                        <Link href={'/deals/' + r.id}>{company || r.name}</Link>
                        {(company || !disabled) && (
                          <EditField type="text" label={'Edit name of ' + r.name} disabled={disabled} value={r.name}
                            save={name => patch({ name })}>
                            {company ? r.name : <>{r.code || statusOptions[r.status]} <Pencil size={11} /></>}
                          </EditField>
                        )}
                      </div>
                    </div>
                  </td>
                  {show('stage') && <td className="reg-stage"><StageCell row={r} move={disabled || move.isPending ? undefined : stage => lossPrompt.request(stage, 1, loss => move.mutate({ id: r.id, stageId: stage.id, loss }), r.status, r.id)} /></td>}
                  {show('amount') && <td className="reg-value">
                    <EditField type="number" label={'Value for ' + r.name} disabled={disabled || r.amount == null} value={String(r.amount ?? '')}
                      save={v => patch({ amount: Number(v) })}>
                      {r.amount == null ? '—' : money ? parseDecimal(r.amount).toLocaleString('en-US', { maximumFractionDigits: currencyDigits(r.currency) }) : formatCurrency(r.amount, r.currency)}
                    </EditField>
                  </td>}
                  {show('expectedCloseDate') && <td className="reg-date" data-late={date.late > 0}>
                    <EditField type="date" label={'Close date for ' + r.name} disabled={disabled||r.status==='WON'||r.status==='LOST'}
                      value={r.expectedCloseDate?.slice(0, 10) ?? ''} save={day => patch({ expectedCloseDate: new Date(day).toISOString() })}>
                      <span title={r.status==='WON'||r.status==='LOST'?'Actual close':'Expected close'}>{date.text}</span>{date.late > 0 && <small>{date.late}{uiLabel("d late")}</small>}
                    </EditField>
                  </td>}
                  {show('nextStep') && <td className="reg-step">{r.step || '—'}</td>}
                  {showStatus && show('status') && <td className="reg-status">
                    <Picker value={r.status} disabled={disabled} label={'Status for ' + r.name}
                      options={Object.entries(statusOptions).map(([value, label]) => ({ value, label }))}
                      onChange={value => patch({ status: value as Deal['status'] })}>
                      {statusOptions[r.status] ?? r.status}
                    </Picker>
                  </td>}
                  {show('owner') && <td className="reg-owner">
                    <Picker value={r.ownerId} disabled={disabled} label={'Owner for ' + r.name + (r.rep ? ' · ' + r.rep : '')}
                      options={ownerOptions} onChange={ownerId => {
                        if (!ownerId || ownerId === r.ownerId) return;
                        handoff.review({
                          dealName: r.name, accountId: r.accountId, ownerId,
                          ownerName: ownerOptions.find(option => option.value === ownerId)?.label || uiLabel('New owner'),
                          onConfirm: () => patch({ ownerId }),
                        });
                      }}>
                      {r.rep ? <><OwnerMark name={r.rep} /><span className="sr-only">{r.rep}</span></> : '—'}
                    </Picker>
                  </td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <footer className="reg-footer">
        <span>{comparing ? '2 ' + uiLabel(many) : (pageCount > 1 ? records.length + ' ' + uiLabel('of') + ' ' : '') + total + ' ' + uiLabel(total === 1 ? singular : many)} · {dealTotals(comparing ? selected : allMatches ?? records)}{!comparing && pageCount > 1 && ' ' + uiLabel(allMatches ? 'across all pages' : 'on this page')}</span>
        <div className="reg-spacer" />
        {!comparing && pageCount > 1 && <>
          <button className="reg-tool" disabled={page <= 1} onClick={() => setPage(page - 1)}>{uiLabel("Previous")}</button>
          {page} / {pageCount}
          <button className="reg-tool" disabled={page >= pageCount} onClick={() => setPage(page + 1)}>{uiLabel("Next")}</button>
        </>}
        {!comparing && <button type="button" className="reg-tool" aria-pressed={compact} onClick={() => setCompact(!compact)}>
          <Rows3 size={15} /> {compact ? 'Standard rows' : 'Compact rows'}
        </button>}
      </footer>
      {ConfirmDialog}
    </>
  );
}
