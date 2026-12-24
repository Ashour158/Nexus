'use client';
import { ModuleGate } from '@/components/layout/module-gate';
import { accessDenied } from '@/lib/access-denied';
import { PermissionDenied } from '@/components/ui/permission-denied';
import { useAuthStore } from '@/stores/auth.store';


import { useMarketingCopy } from '@/components/campaigns/use-marketing-copy';

import { useState } from 'react';
import { Filter, Plus, RefreshCw, Trash2, Users } from 'lucide-react';
import {
  useCreateSegment,
  useEvaluateSegment,
  usePreviewSegment,
  useSegmentMembers,
  useSegments,
  type SegmentCondition,
  type SegmentDefinition,
  type SegmentModule,
  type SegmentOperator,
} from '@/hooks/use-marketing';
import {
  CRMCard,
  CRMEmptyState,
  CRMErrorState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMPageHeader,
  CRMStatusBadge,
  CRMTableShell,
} from '@/components/ui/crm';

const MODULES: SegmentModule[] = ['contact', 'lead', 'account', 'deal'];
const OPERATORS: Array<{ value: SegmentOperator; label: string }> = [
  { value: 'eq', label: 'is' },
  { value: 'neq', label: 'is not' },
  { value: 'gt', label: 'is greater than' },
  { value: 'gte', label: 'is at least' },
  { value: 'lt', label: 'is less than' },
  { value: 'lte', label: 'is at most' },
  { value: 'contains', label: 'contains' },
  { value: 'starts_with', label: 'starts with' },
  { value: 'in', label: 'is one of' },
  { value: 'exists', label: 'is set' },
  { value: 'is_empty', label: 'is empty' },
];
const VALUELESS: SegmentOperator[] = ['exists', 'is_empty'];

const blankCondition = (): SegmentCondition => ({ field: 'email', operator: 'contains', value: '' });

export default function SegmentsPage() {
  return <ModuleGate path="/campaigns/segments"><SegmentsPageContent /></ModuleGate>;
}

function SegmentsPageContent() {
  const { tr, explain, locale } = useMarketingCopy();
  const fields: Record<string, string> = locale === 'ar' ? {
    id: 'معرّف السجل', email: 'البريد الإلكتروني', firstName: 'الاسم الأول', lastName: 'اسم العائلة',
    ownerId: 'معرّف المسؤول', gdprConsent: 'الموافقة على معالجة البيانات', doNotEmail: 'عدم إرسال بريد',
    doNotCall: 'عدم الاتصال هاتفيًا', doNotContact: 'عدم التواصل', company: 'الشركة', source: 'المصدر',
  } : {};
  const segments = useSegments();
  const [name, setName] = useState('');
  const [module, setModule] = useState<SegmentModule>('contact');
  const [match, setMatch] = useState<'ALL' | 'ANY'>('ALL');
  const [conditions, setConditions] = useState<SegmentCondition[]>([blankCondition()]);
  const [selected, setSelected] = useState<string | null>(null);

  const members = useSegmentMembers(selected);
  const preview = usePreviewSegment();
  const canCreate = useAuthStore(s=>s.hasPermission('campaigns:create'));
  const canEvaluate = useAuthStore(s=>s.hasPermission('campaigns:update'));
  const create = useCreateSegment();
  const evaluate = useEvaluateSegment();

  const definition = (): SegmentDefinition => ({
    module,
    match,
    conditions: conditions.filter((c) => VALUELESS.includes(c.operator) || String(c.value ?? '') !== ''),
  });

  const totalMembers = (segments.data ?? []).reduce((sum, s) => sum + (s.lastMemberCount ?? 0), 0);
  const evaluated = (segments.data ?? []).filter((s) => Boolean(s.lastEvaluatedAt)).length;

  if (accessDenied(segments.error)) return <PermissionDenied />;
  return (
    <div className="space-y-6">
      <CRMPageHeader
        icon={Filter}
        eyebrow={tr('Marketing')}
        title={tr('Segments')}
        description={tr('A segment is a saved query over leads, contacts, accounts or deals. Evaluate it to see exactly who it selects.')}
      />

      <CRMMetricGrid>
        <CRMMetricCard icon={Filter} label={tr('Segments')} value={segments.data?.length ?? 0} />
        <CRMMetricCard icon={RefreshCw} label={tr('Evaluated')} value={evaluated} note={tr('resolved at least once')} />
        <CRMMetricCard icon={Users} label={tr('Members selected')} value={totalMembers} note={tr('across all segments')} />
      </CRMMetricGrid>

      <div className="grid gap-6 lg:grid-cols-2">
        <CRMCard title={tr('Build a segment')} description={tr('Pick a record type, then the conditions. Preview before you save.')}>
          <div className="space-y-4">
            <div>
              <label className="text-xs text-slate-500">{tr('Name')}</label>
              <input
                className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm"
                aria-label={tr('Name')} value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={tr('CTOs at target accounts')}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-slate-500">{tr('Records')}</label>
                <select
                  className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm"
                  aria-label={tr('Records')} value={module}
                  onChange={(e) => setModule(e.target.value as SegmentModule)}
                >
                  {MODULES.map((m) => (
                    <option key={m} value={m}>
                      {tr(m)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-xs text-slate-500">{tr('Match')}</label>
                <select
                  className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm"
                  aria-label={tr('Match')} value={match}
                  onChange={(e) => setMatch(e.target.value as 'ALL' | 'ANY')}
                >
                  <option value="ALL">{tr('all conditions')}</option>
                  <option value="ANY">{tr('any condition')}</option>
                </select>
              </div>
            </div>

            {(module==='lead'||module==='contact') && <div className="text-sm">
              <button type="button" className="underline" onClick={()=>{setMatch('ALL');setConditions([
                ...conditions.filter(c=>!(c.field==='email' && c.operator==='exists') && c.field!=='gdprConsent' && c.field!=='doNotContact' && c.field!=='doNotEmail' && c.value!==''),
                {field:'email',operator:'exists'},
                {field:'gdprConsent',operator:'eq',value:'true'},
                {field:module==='contact'?'doNotEmail':'doNotContact',operator:'eq',value:'false'},
              ]);}}>{tr('Require email consent and exclude opt-outs')}</button>
              <p>{tr('Consent and suppression are checked again before sending.')}</p>
            </div>}
            <datalist id="audience-fields">
              {['id','email','firstName','lastName','ownerId','gdprConsent',...(module==='contact'?['doNotEmail','doNotCall']:['doNotContact','company','source'])].map(f=><option key={f} value={fields[f] ?? f}/>)}
            </datalist>
            {conditions.map((condition, index) => (
              <div key={index} className="grid grid-cols-[1fr_1fr_1fr_auto] items-end gap-2">
                <div>
                  <label className="text-xs text-slate-500">{tr('Field')}</label>
                  <input
                    className="mt-1 w-full rounded-md border border-slate-200 px-2 py-2 text-sm"
                    aria-label={tr('Field')}
                    list="audience-fields" value={fields[condition.field] ?? condition.field}
                    onChange={(e) =>
                      setConditions(conditions.map((c, i) => (i === index ? { ...c, field: Object.keys(fields).find(k => fields[k] === e.target.value) ?? e.target.value } : c)))
                    }
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-500">{tr('Operator')}</label>
                  <select
                    className="mt-1 w-full rounded-md border border-slate-200 px-2 py-2 text-sm"
                    aria-label={tr('Operator')} value={condition.operator}
                    onChange={(e) =>
                      setConditions(
                        conditions.map((c, i) =>
                          i === index ? { ...c, operator: e.target.value as SegmentOperator } : c
                        )
                      )
                    }
                  >
                    {OPERATORS.map((op) => (
                      <option key={op.value} value={op.value}>
                        {tr(op.label)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-xs text-slate-500">{tr('Value')}</label>
                  <input
                    className="mt-1 w-full rounded-md border border-slate-200 px-2 py-2 text-sm"
                    aria-label={tr('Value')} value={String(condition.value ?? '')}
                    disabled={VALUELESS.includes(condition.operator)}
                    onChange={(e) =>
                      setConditions(conditions.map((c, i) => (i === index ? { ...c, value: e.target.value } : c)))
                    }
                  />
                </div>
                <button
                  className="rounded-md border border-slate-200 p-2 text-slate-500"
                  onClick={() => setConditions(conditions.filter((_, i) => i !== index))}
                  aria-label={tr('Remove condition')}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}

            <div className="flex flex-wrap gap-2">
              <button
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-3 py-2 text-sm"
                onClick={() => setConditions([...conditions, blankCondition()])}
              >
                <Plus className="h-4 w-4" /> {tr('Add condition')}
              </button>
              <button
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-3 py-2 text-sm"
                onClick={() => preview.mutate(definition())}
              >
                <RefreshCw className="h-4 w-4" /> {tr('Preview')}
              </button>
              {canCreate && <button
                className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-2 text-sm text-white"
                disabled={!name.trim() || create.isPending}
                onClick={() =>
                  create.mutate({ name: name.trim(), definition: definition() }, { onSuccess: () => setName('') })
                }
              >
                {tr('Save segment')}
              </button>}
            </div>

            {preview.data && (
              <div className="rounded-md bg-slate-50 p-3 text-sm">
                <p className="text-slate-700">{locale === 'ar' ? tr(module) + ' · ' + tr(match === 'ALL' ? 'all conditions' : 'any condition') : preview.data.description}</p>
                <p className="mt-1 text-slate-500">
                  {preview.data.matched} {tr('of')} {preview.data.candidates} {tr('records match right now.')}
                </p>
                {!!preview.data.excluded?.length && <details className="mt-2">
                  <summary>{tr('Excluded')} ({preview.data.excluded.length})</summary>
                  <ul className="max-h-52 overflow-auto">{preview.data.excluded.map((row, i) =>
                    <li key={i}>{row.name} · {tr(row.reason)}</li>)}</ul>
                </details>}
              </div>
            )}
            {preview.error && <p className="text-sm text-red-600">{explain(preview.error)}</p>}
            {create.error && <p className="text-sm text-red-600">{explain(create.error)}</p>}
          </div>
        </CRMCard>

        <CRMCard title={tr('Saved segments')} description={tr('Evaluate one to store the membership a campaign can use.')}>
          {segments.isLoading && <p className="text-sm text-slate-500">{tr('Loading…')}</p>}
          {segments.error && <CRMErrorState description={explain(segments.error)} />}
          {segments.data && segments.data.length === 0 && (
            <CRMEmptyState icon={Filter} title={tr('No segments yet')} description={tr('Build one on the left and save it.')} />
          )}
          <div className="space-y-3">
            {(segments.data ?? []).map((segment) => (
              <div key={segment.id} className="rounded-md border border-slate-200 p-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-medium text-slate-900">{segment.name}</p>
                    <p className="text-xs text-slate-500">{segment.description}</p>
                  </div>
                  <CRMStatusBadge tone={segment.lastEvaluatedAt ? 'emerald' : 'slate'}>
                    {tr(segment.lastEvaluatedAt ? 'evaluated' : 'draft')}
                  </CRMStatusBadge>
                </div>
                <div className="mt-2 flex items-center gap-3 text-xs text-slate-500">
                  <span>{segment.lastMemberCount} {tr('members')}</span>
                  {canEvaluate && <button
                    className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1"
                    onClick={() => evaluate.mutate(segment.id)}
                    disabled={evaluate.isPending}
                  >
                    <RefreshCw className="h-3 w-3" /> {tr('Evaluate')}
                  </button>}
                  <button className="underline" onClick={() => setSelected(segment.id)}>
                    {tr('View members')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </CRMCard>
      </div>

      {selected && (
        <CRMCard title={tr('Members')} description={tr('Exactly what the last evaluation selected.')}>
          {members.isLoading && <p className="text-sm text-slate-500">{tr('Loading…')}</p>}
          {accessDenied(members.error) ? <PermissionDenied /> : members.error && <CRMErrorState description={explain(members.error)} />}
          {members.data && members.data.length === 0 && (
            <CRMEmptyState icon={Users} title={tr('No members yet')} description={tr('Evaluate the segment to fill it.')} />
          )}
          {members.data && members.data.length > 0 && (
            <CRMTableShell>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-start text-xs uppercase text-slate-500">
                    <th className="py-2">{tr('Record')}</th>
                    <th className="py-2">{tr('Name')}</th>
                    <th className="py-2">{tr('Email')}</th>
                    <th className="py-2">{tr('Added')}</th>
                  </tr>
                </thead>
                <tbody>
                  {members.data.map((member) => (
                    <tr key={member.id} className="border-t border-slate-100">
                      <td className="py-2 font-mono text-xs">{member.entityId}</td>
                      <td className="py-2">
                        {[member.snapshot?.firstName, member.snapshot?.lastName].filter(Boolean).join(' ') ||
                          String(member.snapshot?.name ?? '—')}
                      </td>
                      <td className="py-2">{String(member.snapshot?.email ?? '—')}</td>
                      <td className="py-2 text-xs text-slate-500">{new Date(member.addedAt).toLocaleString(locale)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CRMTableShell>
          )}
        </CRMCard>
      )}
    </div>
  );
}
