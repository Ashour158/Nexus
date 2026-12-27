'use client';

import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, CheckCircle2, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';
import { Button } from '@/components/ui/button';

type ComplianceDriver = 'NONE' | 'ZATCA_SA_V2' | 'ETA_EG_V1' | 'FTA_AE_PEPPOL';

type LegalEntity = {
  id: string;
  code: string;
  legalName: string;
  commercialRegNo?: string | null;
  taxRegistrationNo: string;
  countryCode: string;
  baseCurrency: string;
  bankIban?: string | null;
  bankSwift?: string | null;
  complianceDriver: ComplianceDriver;
  icvCounter: number;
  lastInvoiceHash?: string | null;
  isDefault: boolean;
  isActive: boolean;
  hasCredentials?: boolean;
};

type ComplianceValidationResult = {
  legalEntityId: string;
  driver: ComplianceDriver;
  valid: boolean;
  icvCounter: number;
  hasChainedHash: boolean;
  issues: Array<{ code: string; field: string; message: string; severity: 'ERROR' | 'WARNING' }>;
};

const DRIVER_LABELS: Record<ComplianceDriver, string> = {
  NONE: 'None (No statutory clearance)',
  ZATCA_SA_V2: 'Saudi ZATCA Phase 2 (Fatoora UBL 2.1)',
  ETA_EG_V1: 'Egypt ETA e-Invoicing (JSON v1.0)',
  FTA_AE_PEPPOL: 'UAE FTA Peppol (PINT AE UBL 2.1)',
};

export default function LegalEntitiesSettingsPage() {
  const token = useAuthStore((s) => s.accessToken);
  const tenantId = useAuthStore(s => s.tenantId);
  const userId = useAuthStore(s => s.userId);
  const qc = useQueryClient();

  const [form, setForm] = useState({
    code: '',
    legalName: '',
    commercialRegNo: '',
    taxRegistrationNo: '',
    countryCode: 'SA',
    baseCurrency: 'SAR',
    bankIban: '',
    bankSwift: '',
    complianceDriver: 'ZATCA_SA_V2' as ComplianceDriver,
    isDefault: false,
  });

  const [preflight, setPreflight] = useState<Record<string, ComplianceValidationResult>>({});

  const entitiesQuery = useQuery({
    queryKey: ['finance-legal-entities', tenantId, userId],
    enabled: Boolean(tenantId && userId),
    queryFn: async () => {
      const res = await fetch('/api/finance/legal-entities', {
        headers: { ...(token ? {Authorization: `Bearer ${token}`} : {}) },
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? 'Failed to load legal entities');
      }
      return (json.data ?? []) as LegalEntity[];
    },
  });

  const createEntity = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/finance/legal-entities', {
        method: 'POST',
        headers: { ...(token ? {Authorization: `Bearer ${token}`} : {}), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...form,
          commercialRegNo: form.commercialRegNo.trim() || null,
          bankIban: form.bankIban.trim() || null,
          bankSwift: form.bankSwift.trim() || null,
        }),
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? 'Failed to create legal entity');
      }
      return json.data as LegalEntity;
    },
    onSuccess: () => {
      notify.success('Legal entity created');
      setForm({
        code: '',
        legalName: '',
        commercialRegNo: '',
        taxRegistrationNo: '',
        countryCode: 'SA',
        baseCurrency: 'SAR',
        bankIban: '',
        bankSwift: '',
        complianceDriver: 'ZATCA_SA_V2',
        isDefault: false,
      });
      qc.invalidateQueries({ queryKey: ['finance-legal-entities'] });
    },
    onError: (err) => notify.error('Could not create legal entity', err.message),
  });

  const deactivateEntity = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/finance/legal-entities/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { ...(token ? {Authorization: `Bearer ${token}`} : {}) },
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? 'Failed to deactivate legal entity');
      }
    },
    onSuccess: () => {
      notify.success('Legal entity deactivated');
      qc.invalidateQueries({ queryKey: ['finance-legal-entities'] });
    },
    onError: (err) => notify.error('Deactivation failed', err.message),
  });

  const runPreflight = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/finance/legal-entities/${encodeURIComponent(id)}/validate`, {
        method: 'POST',
        headers: { ...(token ? {Authorization: `Bearer ${token}`} : {}) },
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? 'Pre-flight check failed');
      }
      return json.data as ComplianceValidationResult;
    },
    onSuccess: (result) => {
      setPreflight((prev) => ({ ...prev, [result.legalEntityId]: result }));
      if (result.valid) {
        notify.success('Compliance pre-flight passed');
      } else {
        notify.error('Compliance pre-flight found issues', result.issues[0]?.message);
      }
    },
    onError: (err) => notify.error('Pre-flight check failed', err.message),
  });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    createEntity.mutate();
  }

  return (
    <div className="space-y-6 p-6">
      <header>
        <div className="flex items-center gap-2">
          <Building2 className="h-6 w-6 text-primary" />
          <h1 className="text-2xl font-bold text-on-surface">Legal Entities &amp; E-Invoicing</h1>
        </div>
        <p className="mt-1 text-sm text-on-surface-variant">
          Configure operating subsidiaries, TRN/VAT registrations, monotonic ICV counters, and regional statutory drivers (ZATCA Phase 2, Egypt ETA v1.0, UAE PINT AE).
        </p>
      </header>

      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-4 text-sm font-semibold text-on-surface">Add Operating Subsidiary</h2>
        <form onSubmit={onSubmit} className="grid gap-3 md:grid-cols-3">
          <div>
            <label htmlFor="le-code" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Entity Code
            </label>
            <input
              id="le-code"
              required
              value={form.code}
              onChange={(e) => setForm((s) => ({ ...s, code: e.target.value.toUpperCase() }))}
              placeholder="KSA-HQ"
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="le-name" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Legal Name
            </label>
            <input
              id="le-name"
              required
              value={form.legalName}
              onChange={(e) => setForm((s) => ({ ...s, legalName: e.target.value }))}
              placeholder="Nexus Trading LLC"
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="le-trn" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Tax Registration No (VAT / TRN)
            </label>
            <input
              id="le-trn"
              required
              value={form.taxRegistrationNo}
              onChange={(e) => setForm((s) => ({ ...s, taxRegistrationNo: e.target.value }))}
              placeholder="310122393500003"
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm font-mono text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="le-country" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Country (ISO-2)
            </label>
            <select
              id="le-country"
              value={form.countryCode}
              onChange={(e) => {
                const cc = e.target.value;
                const nextCurrency = cc === 'SA' ? 'SAR' : cc === 'EG' ? 'EGP' : cc === 'AE' ? 'AED' : 'USD';
                const nextDriver: ComplianceDriver =
                  cc === 'SA' ? 'ZATCA_SA_V2' : cc === 'EG' ? 'ETA_EG_V1' : cc === 'AE' ? 'FTA_AE_PEPPOL' : 'NONE';
                setForm((s) => ({ ...s, countryCode: cc, baseCurrency: nextCurrency, complianceDriver: nextDriver }));
              }}
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            >
              <option value="SA">Saudi Arabia (SA)</option>
              <option value="EG">Egypt (EG)</option>
              <option value="AE">United Arab Emirates (AE)</option>
              <option value="US">United States (US)</option>
              <option value="GB">United Kingdom (GB)</option>
            </select>
          </div>
          <div>
            <label htmlFor="le-currency" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Base Currency
            </label>
            <input
              id="le-currency"
              required
              maxLength={3}
              value={form.baseCurrency}
              onChange={(e) => setForm((s) => ({ ...s, baseCurrency: e.target.value.toUpperCase() }))}
              placeholder="SAR"
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="le-driver" className="mb-1 block text-xs font-medium text-on-surface-variant">
              E-Invoicing Compliance Driver
            </label>
            <select
              id="le-driver"
              value={form.complianceDriver}
              onChange={(e) => setForm((s) => ({ ...s, complianceDriver: e.target.value as ComplianceDriver }))}
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            >
              {Object.entries(DRIVER_LABELS).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="le-cr" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Commercial Reg No (CR)
            </label>
            <input
              id="le-cr"
              value={form.commercialRegNo}
              onChange={(e) => setForm((s) => ({ ...s, commercialRegNo: e.target.value }))}
              placeholder="1010123456"
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="le-iban" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Bank IBAN
            </label>
            <input
              id="le-iban"
              value={form.bankIban}
              onChange={(e) => setForm((s) => ({ ...s, bankIban: e.target.value }))}
              placeholder="SA0380000000608010167519"
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm font-mono text-on-surface"
            />
          </div>
          <div className="flex items-end justify-between gap-3">
            <label className="flex items-center gap-2 text-xs text-on-surface">
              <input
                type="checkbox"
                checked={form.isDefault}
                onChange={(e) => setForm((s) => ({ ...s, isDefault: e.target.checked }))}
              />
              Default entity
            </label>
            <Button type="submit" disabled={createEntity.isPending}>
              {createEntity.isPending ? 'Saving...' : 'Add Subsidiary'}
            </Button>
          </div>
        </form>
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-4 text-sm font-semibold text-on-surface">Configured Legal Entities</h2>
        {entitiesQuery.isError ? (
          <div role="alert" className="rounded-lg border border-error/40 bg-error-container/30 p-3 text-sm text-on-error-container">
            {entitiesQuery.error instanceof Error ? entitiesQuery.error.message : 'Unable to load legal entities'}
          </div>
        ) : entitiesQuery.isLoading ? (
          <p className="text-sm text-on-surface-variant">Loading legal entities...</p>
        ) : (entitiesQuery.data ?? []).length === 0 ? (
          <p className="text-sm text-on-surface-variant">No legal entities configured yet. Add your primary subsidiary above.</p>
        ) : (
          <div className="space-y-3">
            {(entitiesQuery.data ?? []).map((entity) => {
              const check = preflight[entity.id];
              return (
                <div
                  key={entity.id}
                  className="rounded-lg border border-outline-variant/80 bg-surface-container-lowest p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="rounded bg-surface-container-high px-2 py-0.5 font-mono text-xs font-semibold">
                          {entity.code}
                        </span>
                        <h3 className="font-semibold text-on-surface">{entity.legalName}</h3>
                        {entity.isDefault ? (
                          <span className="rounded bg-primary-container px-2 py-0.5 text-xs font-medium text-on-primary-container">
                            Default
                          </span>
                        ) : null}
                        {!entity.isActive ? (
                          <span className="rounded bg-error-container px-2 py-0.5 text-xs text-on-error-container">
                            Inactive
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 text-xs text-on-surface-variant">
                        TRN: <span className="font-mono">{entity.taxRegistrationNo}</span> ·{' '}
                        {entity.countryCode} / {entity.baseCurrency} · Driver:{' '}
                        <strong>{DRIVER_LABELS[entity.complianceDriver]}</strong>
                      </p>
                      <p className="mt-1 text-xs text-on-surface-variant">
                        Monotonic ICV Counter: <span className="font-mono font-semibold">{entity.icvCounter}</span> · PIH Chain:{' '}
                        <span className="font-mono">
                          {entity.lastInvoiceHash ? `${entity.lastInvoiceHash.slice(0, 18)}...` : 'Genesis'}
                        </span>
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => runPreflight.mutate(entity.id)}
                        disabled={runPreflight.isPending}
                      >
                        <ShieldCheck className="mr-1.5 h-4 w-4" />
                        Validate Compliance
                      </Button>
                      {entity.isActive ? (
                        <Button
                          type="button"
                          variant="destructive"
                          onClick={() => deactivateEntity.mutate(entity.id)}
                          disabled={deactivateEntity.isPending}
                          aria-label={`Deactivate ${entity.legalName}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {check ? (
                    <div
                      role="status"
                      className={`mt-3 rounded-lg border p-3 text-xs ${
                        check.valid
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
                          : 'border-error/40 bg-error-container/30 text-on-error-container'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 font-semibold">
                        {check.valid ? (
                          <CheckCircle2 className="h-4 w-4" />
                        ) : (
                          <ShieldAlert className="h-4 w-4" />
                        )}
                        {check.valid
                          ? `Pre-flight ready for ${check.driver} (next ICV #${check.icvCounter + 1})`
                          : `${check.issues.length} compliance issue(s) found`}
                      </div>
                      {check.issues.length > 0 ? (
                        <ul className="mt-1.5 list-disc space-y-0.5 ps-5">
                          {check.issues.map((issue) => (
                            <li key={`${issue.code}-${issue.field}`}>
                              <strong>[{issue.severity}]</strong> {issue.message}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
