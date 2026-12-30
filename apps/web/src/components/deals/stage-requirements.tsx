'use client';

import { useContext } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';

import type { Deal, Stage } from '@nexus/shared-types';
import { Input } from '@/components/ui/input';

type Fields = Record<string, unknown>;
export type EvidenceDraft = { customFields?: Fields; meddicicData?: Fields; source?: string };
type Section = 'customFields' | 'meddicicData';

export function requirements(stage: Stage): string[] {
  return Array.isArray(stage.requiredFields)
    ? [...new Set(stage.requiredFields.filter((f): f is string => typeof f === 'string' && !!f))]
    : [];
}

function field(record: unknown, path: string[]) {
  return path.reduce<unknown>((node, key) => node && typeof node === 'object' && Object.hasOwn(node, key)
    ? (node as Fields)[key] : undefined, record);
}

// Mirror the server's presence check without treating a zero amount as missing.
function present(value: unknown) {
  if (typeof value === 'string') return Boolean(value.trim());
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return value != null;
}

export function evidenceLabel(name: string) {
  const words = name.replace(/^(customFields|meddicicData)\./, '').replace(/[._]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const builtIn = ['name', 'amount', 'currency', 'expectedCloseDate', 'ownerId', 'pipelineId', 'forecastCategory', 'status'];

function inputPath(name: string) {
  const [root, ...rest] = name.split('.');
  if (!rest.length || rest.some(k => !k || ['__proto__', 'constructor', 'prototype'].includes(k))) return;
  if (root === 'customFields') return rest;
  if (root !== 'meddicicData') return;
  if (rest.length === 1) return [...rest, ['economicBuyer', 'champion'].includes(rest[0]) ? 'name' : 'notes'];
  if (rest.length === 2 && ['name', 'notes'].includes(rest[1])) return rest;
}

function replaceText(node: unknown, [key, ...rest]: string[], text: string): Fields {
  const previous = node && typeof node === 'object' ? node as Fields : {};
  return { ...previous, [key]: rest.length ? replaceText(field(previous, [key]), rest, text) : text };
}

export function StageRequirements({ stage, record, draft, change }: {
  stage: Stage; record: Deal & { contacts?: unknown[] }; draft: EvidenceDraft; change: (draft: EvidenceDraft) => void;
}) {
  const names = requirements(stage);
  const arabic = useContext(NavigationLocale) === 'ar';
  const current = { ...record, ...draft, contactIds: record.contacts };
  return <section aria-label={arabic ? 'متطلبات المرحلة' : 'Stage requirements'} className="space-y-3 rounded-lg border border-outline-variant p-4 text-sm">
    <h2 className="font-semibold">{arabic ? 'قبل الانتقال إلى' : 'Before moving to'} {stage.name}</h2>
    {names.length === 0 && <p>{arabic ? 'لا توجد حقول إضافية مطلوبة لهذه المرحلة.' : 'No additional fields configured for this stage.'}</p>}
    {names.map(name => {
      const label = evidenceLabel(name);
      const path = inputPath(name);
      const root = name.split('.')[0] as Section;
      const data = current[root];
      const text = path ? field(data, path) : undefined;
      const value = field(current, name.split('.'));
      const editable = path && data !== undefined && (text == null || typeof text === 'string');
      const inline = editable || name === 'source';
      const complete = present(value);
      const target = builtIn.includes(name) || inline ? 'evidence-' + name : undefined;
      return <div key={name} className="space-y-1">
        <div className={complete ? 'text-on-surface-variant' : 'font-medium text-warning'}>
          {complete ? (arabic ? 'متوفر' : 'Provided') : (arabic ? 'مطلوب' : 'Required')} · {target ? <a className="underline" href={'#' + target}>{label}</a> : label}
        </div>
        {editable && path && <Input id={target} aria-label={label} value={String(text ?? '')} required={!complete}
          onChange={event => {
            const next = replaceText(data, path, event.target.value);
            if (root === 'meddicicData' && path[1] === 'name' && ['economicBuyer', 'champion'].includes(path[0])) {
              next[path[0]] = { ...next[path[0]] as Fields, identified: !!event.target.value.trim() };
            }
            change({ ...draft, [root]: next });
          }} />}
        {name === 'source' && <Input id={target} aria-label={label} value={current.source ?? ''} required
          onChange={event => change({ ...draft, source: event.target.value })} />}
        {!complete && !target && <p>{name === 'contactIds' ? 'Link a contact on the deal first.' :
          'Complete this field in the deal record or ask your pipeline administrator for access.'}</p>}
      </div>;
    })}
    <p className="text-xs text-on-surface-variant">
      {arabic ? 'عند الحفظ، يتحقق النظام من جهات الاتصال المرتبطة والأنشطة المكتملة وشروط الانتقال. لا يمكن للمندوبين تجاوز هذه الشروط، ولا يعدّلها إلا مسؤول مسار المبيعات.' :
        'Nexus also checks linked contacts, completed activities and transition rules on save. Only a pipeline administrator can revise the entry rules. Sellers cannot bypass them.'}
    </p>
  </section>;
}
