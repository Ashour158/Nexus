'use client';

import { taxCountries } from '@/lib/profile-options';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import { DEFAULT_RATE_PERCENT, formatStoredRate, storedRateToPercent, taxRatePayload } from '@/lib/tax-rate';

type TaxZone = { isActive: boolean; id: string; name: string; country?: string | null };
type TaxRate = { isActive: boolean; isDefault: boolean; id: string; zoneId: string; name: string; code: string; rate: number };

export default function TaxSettingsPage(): JSX.Element {
  const token = useAuthStore((s) => s.accessToken);
  const qc = useQueryClient();
  const [zoneId, editZone] = useState('');
  const [rateId, editRate] = useState('');
  const [isDefault, setDefault] = useState(false);
  const toggle = useMutation({
    mutationFn: async ({ kind, id, isActive }: { kind: 'rates' | 'zones'; id: string; isActive: boolean }) => {
      const res = await fetch('/api/finance/tax-' + kind + '/' + encodeURIComponent(id), {
        method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !isActive }),
      });
      if (!res.ok) throw new Error('Check that the zone is active and has a VAT country.');
      await qc.invalidateQueries({ queryKey: ['finance-tax-' + kind] });
    },
    onError: error => notify.error('Update failed', error.message),
  });
  const [zoneError, setZoneError] = useState('');
  const [zoneForm, setZoneForm] = useState({ name: '', country: '' });
  const [rateForm, setRateForm] = useState({
    zoneId: '',
    name: '',
    code: 'VAT_STANDARD',
    // Percent, as a person reads it. The stored value is a fraction; see lib/tax-rate.
    rate: DEFAULT_RATE_PERCENT,
  });

  const zones = useQuery({
    queryKey: ['finance-tax-zones'],
    queryFn: async () => {
      const res = await fetch('/api/finance/tax-zones', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json();
      return (json.data ?? []) as TaxZone[];
    },
  });

  const rates = useQuery({
    queryKey: ['finance-tax-rates'],
    queryFn: async () => {
      const res = await fetch('/api/finance/tax-rates', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json();
      return (json.data ?? []) as TaxRate[];
    },
  });

  const createZone = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/finance/tax-zones' + (zoneId ? '/' + encodeURIComponent(zoneId) : ''), {
        method: zoneId ? 'PATCH' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: zoneForm.name.trim(), country: zoneForm.country || null }),
      });
      return res.json();
    },
    onSuccess: (json) => {
      if (json.success) {
        notify.success('Tax zone saved');
        editZone('');
        setZoneForm({ name: '', country: '' });
        qc.invalidateQueries({ queryKey: ['finance-tax-zones'] });
      } else notify.error('Create failed', typeof json.error === 'string' ? json.error : json.error?.message ?? 'Check the values and retry.');
    },
    onError: () => {
      notify.error('Create failed', 'Check your connection and retry.');
    },
  });

  const createRate = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/finance/tax-rates' + (rateId ? '/' + encodeURIComponent(rateId) : ''), {
        method: rateId ? 'PATCH' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...taxRatePayload(rateForm), isDefault }),
      });
      return res.json();
    },
    onSuccess: (json) => {
      if (json.success) {
        notify.success('Tax rate saved');
        editRate('');
        setDefault(false);
        setRateForm({ zoneId: '', name: '', code: 'VAT_STANDARD', rate: DEFAULT_RATE_PERCENT });
        qc.invalidateQueries({ queryKey: ['finance-tax-rates'] });
      } else notify.error('Create failed', typeof json.error === 'string' ? json.error : json.error?.message ?? 'Check the values and retry.');
    },
    onError: () => {
      notify.error('Create failed', 'Check your connection and retry.');
    },
  });

  return (
    <div className="space-y-4 p-6">
      <h1 className="text-2xl font-semibold text-on-surface ">Tax Settings</h1>

      <section className="rounded-lg border bg-surface p-4 dark:border-outline-variant dark:bg-surface">
        <h2 className="mb-2 text-sm font-semibold dark:text-outline">{zoneId ? 'Edit tax zone' : 'Add Tax Zone'}</h2>
        <div className="grid gap-2 md:grid-cols-3">
          <input
            aria-label="Zone name"
            aria-invalid={Boolean(zoneError)}
            value={zoneForm.name}
            onChange={(e) => { setZoneError(''); setZoneForm((s) => ({ ...s, name: e.target.value })); }}
            className="rounded border bg-surface px-3 py-2 text-sm dark:border-outline-variant dark:bg-surface "
            placeholder="KSA VAT"
          />
          <select
            aria-label="VAT country"
            value={zoneForm.country}
            onChange={(e) => setZoneForm((s) => ({ ...s, country: e.target.value }))}
            className="rounded border border-outline-variant bg-surface px-3 py-2 text-sm"
          >
            <option value="">Select VAT country</option>
            {taxCountries.map(({ value, label }) => <option key={value} value={value}>{label} ({value})</option>)}
          </select>
          <Button disabled={createZone.isPending} onClick={() => {
            if (!zoneForm.name.trim()) return setZoneError('Enter the tax zone name.');
            if (!zoneForm.country) return setZoneError('Choose a VAT country.');
            createZone.mutate();
          }}>{zoneId ? 'Save zone' : 'Add Zone'}</Button>
          {zoneId && <Button onClick={() => { editZone(''); setZoneForm({ name: '', country: '' }); }}>Cancel</Button>}
          {zoneError && <p role="alert" className="text-sm text-error">{zoneError}</p>}
        </div>
      </section>

      <section className="rounded-lg border bg-surface p-4 dark:border-outline-variant dark:bg-surface">
        <h2 className="mb-2 text-sm font-semibold dark:text-outline">{rateId ? 'Edit tax rate' : 'Add Tax Rate'}</h2>
        <div className="grid gap-2 md:grid-cols-5">
          <select
            aria-label="Tax zone"
            value={rateForm.zoneId}
            onChange={(e) => setRateForm((s) => ({ ...s, zoneId: e.target.value }))}
            className="rounded border bg-surface px-3 py-2 text-sm dark:border-outline-variant dark:bg-surface "
          >
            <option value="">Select zone</option>
            {(zones.data ?? []).map((z) => (
              <option key={z.id} value={z.id}>
                {z.name}
              </option>
            ))}
          </select>
          <input value={rateForm.name} onChange={(e) => setRateForm((s) => ({ ...s, name: e.target.value }))} className="rounded border bg-surface px-3 py-2 text-sm dark:border-outline-variant dark:bg-surface " placeholder="Standard VAT" />
          <input value={rateForm.code} onChange={(e) => setRateForm((s) => ({ ...s, code: e.target.value }))} className="rounded border bg-surface px-3 py-2 text-sm dark:border-outline-variant dark:bg-surface " placeholder="VAT_STANDARD" />
          <input type="number" aria-label="Rate (%)" placeholder="Rate (%)" value={rateForm.rate} onChange={(e) => setRateForm((s) => ({ ...s, rate: Number(e.target.value || 0) }))} className="rounded border bg-surface px-3 py-2 text-sm dark:border-outline-variant dark:bg-surface " />
          <label><input type="checkbox" checked={isDefault} onChange={e => setDefault(e.target.checked)} /> Default in zone</label>
          <Button disabled={createRate.isPending || !rateForm.zoneId || !rateForm.name.trim() || !rateForm.code.trim() || rateForm.rate < 0 || rateForm.rate > 100}
            onClick={() => createRate.mutate()}>{rateId ? 'Save rate' : 'Add Rate'}</Button>
          {rateId && <Button onClick={() => { editRate(''); setDefault(false); setRateForm({ zoneId: '', name: '', code: 'VAT_STANDARD', rate: DEFAULT_RATE_PERCENT }); }}>Cancel</Button>}
        </div>
      </section>

      <section className="rounded-lg border bg-surface p-3 dark:border-outline-variant dark:bg-surface">
        <h2 className="mb-2 text-sm font-semibold dark:text-outline">Zones</h2>
        <ul className="text-sm dark:text-outline">
          {(zones.data ?? []).map((z) => (
            <li key={z.id} className="border-t px-2 py-2 first:border-t-0 dark:border-outline-variant">
              <Button onClick={() => { editZone(z.id); setZoneForm({ name: z.name, country: z.country ?? '' }); }}>Edit</Button>
              <Button disabled={toggle.isPending || (!z.isActive && !z.country)} onClick={() => toggle.mutate({ ...z, kind: 'zones' })}>{z.isActive ? 'Deactivate' : 'Activate'}</Button>
              {z.name} {z.country ? `(${z.country})` : ''}
            </li>
          ))}
        </ul>
      </section>

      <section className="rounded-lg border bg-surface p-3 dark:border-outline-variant dark:bg-surface">
        <h2 className="mb-2 text-sm font-semibold dark:text-outline">Rates</h2>
        <ul className="text-sm dark:text-outline">
          {(rates.data ?? []).map((r) => (
            <li key={r.id} className="border-t px-2 py-2 first:border-t-0 dark:border-outline-variant">
              <Button onClick={() => { editRate(r.id); setDefault(r.isDefault); setRateForm({ zoneId: r.zoneId, name: r.name, code: r.code, rate: storedRateToPercent(r.rate) }); }}>Edit</Button>
              <Button disabled={toggle.isPending} onClick={() => toggle.mutate({ ...r, kind: 'rates' })}>{r.isActive ? 'Deactivate' : 'Activate'}</Button>
              {zones.data?.find(z => z.id === r.zoneId)?.name} · {r.name} — {formatStoredRate(r.rate)} ({r.code})
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

