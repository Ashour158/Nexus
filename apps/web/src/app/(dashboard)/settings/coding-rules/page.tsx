'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { PermissionDenied } from '@/components/ui/permission-denied';

type Rule = {
  id: string; name: string; prefix: string; pattern: string; separator: string;
  isActive: boolean; resetPolicy: string; sequenceScope: string;
};

const api = apiClients.customModules;
const field = 'mt-1 block w-full rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm';
const formats = [
  { pattern: '{PREFIX}{SEQ:6}', label: 'Sequence' },
  { pattern: '{PREFIX}{YYYY}{SEQ:6}', label: 'Year and sequence' },
  { pattern: '{PREFIX}{YYYY}{MM}{SEQ:6}', label: 'Year, month and sequence' },
];

export default function CodingRulesPage() {
  const tenant = useAuthStore(s => s.tenantId);
  const read = useAuthStore(s => s.hasPermission('settings:read'));
  const write = useAuthStore(s => s.hasPermission('settings:update'));
  const query = useQuery({
    queryKey: ['account-coding-rules', tenant],
    enabled: read && Boolean(tenant),
    queryFn: () => api.get<Rule[]>('/coding-rules', { params: { entityType: 'ACCOUNT' } }),
  });

  if (!read) return <PermissionDenied permission="settings:read" />;
  return (
    <main className="max-w-3xl space-y-5 p-6">
      <header>
        <h1 className="text-xl font-semibold">Account numbering</h1>
        <p className="mt-2 text-sm text-on-surface-variant">
          Assign a reference when an account is created without a code. Existing accounts and manually entered
          codes stay unchanged. Invoice and quote numbering are managed separately.
        </p>
      </header>
      {query.isError ? <p role="alert">Could not load numbering rules. <button className="underline" onClick={() => void query.refetch()}>Retry</button></p>
        : !query.data ? <p>Loading numbering rules…</p>
        : query.data.length ? query.data.map(rule => (
          <RuleEditor key={[tenant, rule.id, rule.name, rule.prefix, rule.pattern, rule.separator, rule.isActive].join(':')}
            saved={rule} write={write} anotherActive={query.data.some(r => r.id !== rule.id && r.isActive)} />
        )) : write ? <RuleEditor key={tenant} write /> : <p>No account numbering rule configured.</p>}
    </main>
  );
}

function RuleEditor({ saved, write, anotherActive }: { saved?: Rule; write: boolean; anotherActive?: boolean }) {
  const qc = useQueryClient();
  const [name, setName] = useState(saved?.name ?? 'Account reference');
  const [prefix, setPrefix] = useState(saved?.prefix ?? 'ACC');
  const [separator, setSeparator] = useState(saved?.separator ?? '-');
  const [pattern, setPattern] = useState(saved?.pattern ?? formats[0].pattern);
  const [active, setActive] = useState(saved?.isActive ?? true);
  const preview = useMutation({
    mutationFn: () => api.post<{ previewCode: string }>('/coding-rules/' + saved!.id + '/preview', { sampleInputs: {} }),
  });
  const save = useMutation({
    mutationFn: async () => {
      const body = { name: name.trim(), prefix: prefix.trim(), separator, pattern, isActive: active };
      if (saved) return api.patch('/coding-rules/' + saved.id, body);
      return api.post('/coding-rules', { ...body, entityType: 'ACCOUNT', sequenceScope: 'TENANT',
        resetPolicy: 'NEVER', isRequired: false, isManualOverrideAllowed: true });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['account-coding-rules'] }),
  });
  const known = formats.find(f => f.pattern === pattern);
  const sample = [prefix.trim(), pattern.includes('{YYYY}') && String(new Date().getUTCFullYear()), pattern.includes('{MM}') && '01', '000001']
    .filter(Boolean).join(separator);
  const conflict = Boolean(active && anotherActive && !saved?.isActive);
  const valid = Boolean(name.trim() && (known || pattern === saved?.pattern) && !conflict);
  return (
    <form className="space-y-4 rounded-lg border border-outline-variant bg-surface p-5"
      onSubmit={e => { e.preventDefault(); if (write && valid && !save.isPending) save.mutate(); }}>
      <fieldset disabled={!write || save.isPending} className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
        <label>Rule name<input className={field} required maxLength={100} value={name} onChange={e => setName(e.target.value)} /></label>
        <label>Prefix<input className={field} maxLength={20} value={prefix} onChange={e => setPrefix(e.target.value)} /></label>
        <label>Format<select className={field} value={pattern} onChange={e => setPattern(e.target.value)}>
          {saved && !formats.some(f => f.pattern === saved.pattern) && <option value={saved.pattern}>{saved.pattern}</option>}
          {formats.map(f => <option key={f.pattern} value={f.pattern}>{f.label}</option>)}
        </select></label>
        <label>Separator<input className={field} maxLength={5} value={separator} onChange={e => setSeparator(e.target.value)} /></label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} />Active</label>
      </fieldset>
      <p className="text-sm">Scope · {saved?.sequenceScope ?? 'TENANT'} · Reset · {saved?.resetPolicy ?? 'NEVER'}</p>
      {known && <p className="text-sm">Format example · <strong>{sample}</strong></p>}
      {conflict && <p role="alert">Deactivate the other rule before enabling this one.</p>}
      <div className="flex flex-wrap gap-3">
        {write && <Button type="submit" disabled={!valid || save.isPending}>{saved ? 'Save changes' : 'Create rule'}</Button>}
        {saved && <Button type="button" variant="secondary" disabled={preview.isPending} onClick={() => preview.mutate()}>Preview saved rule</Button>}
      </div>
      {preview.data && <p role="status">Saved format example · {preview.data.previewCode}</p>}
      {save.isError && <p role="alert">Unable to save this numbering rule. Check your permissions and retry.</p>}
      {preview.isError && <p role="alert">Unable to preview the saved rule.</p>}
    </form>
  );
}
