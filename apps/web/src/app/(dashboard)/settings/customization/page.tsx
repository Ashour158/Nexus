'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Blocks,
  Bell,
  Bot,
  Check,
  Database,
  LayoutTemplate,
  Palette,
  Save,
  Sliders,
  Sparkles,
  Workflow,
} from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';

interface FeatureFlag {
  name: string;
  description: string;
  enabled: boolean;
  tenants: string[];
  users: string;
  rollout: number;
  modifiedBy: string;
  modifiedAt: string;
}

type FeatureCategory = 'SALES' | 'FINANCE' | 'COMMS' | 'AUTOMATION' | 'PLATFORM';

interface FeatureCatalogItem {
  name: string;
  label: string;
  description: string;
  category: FeatureCategory;
  defaultEnabled: boolean;
}

const FEATURE_CATALOG: FeatureCatalogItem[] = [
  { name: 'SALES_PIPELINES', label: 'Multi-Pipeline & Deal Rooms', description: 'Deals, Kanban pipelines, stages, and buyer Deal Rooms.', category: 'SALES', defaultEnabled: true },
  { name: 'RULE_FORECASTING', label: 'Sales Forecasting & Quotas', description: 'Forecast hierarchy, submissions, overrides, and rep quotas.', category: 'SALES', defaultEnabled: true },
  { name: 'PRODUCT_CATALOG', label: 'Product Catalog & Price Books', description: 'Products, tiered price books, and quote line items.', category: 'SALES', defaultEnabled: true },
  { name: 'COMMISSION_TRACKER', label: 'Commission & Incentives', description: 'Automated rep commission calculations and leaderboards.', category: 'FINANCE', defaultEnabled: true },
  { name: 'MENA_E_INVOICING', label: 'Multi-Entity & E-Invoicing (ZATCA / ETA / PINT AE)', description: 'Legal entities, gap-free numbering, and regional tax clearance.', category: 'FINANCE', defaultEnabled: true },
  { name: 'MARGIN_GUARDRAILS', label: 'CPQ Margin Guardrails & Simulator', description: 'Live margin floor checks and approval triggers on quotes.', category: 'FINANCE', defaultEnabled: true },
  { name: 'REGIONAL_PAYMENTS', label: 'Regional Payment Links (Moyasar / Tap)', description: 'Online payment links and automated HMAC webhook reconciliation.', category: 'FINANCE', defaultEnabled: true },
  { name: 'EMAIL_SEQUENCES', label: 'Email Sequences & Cadences', description: 'Automated multi-step outreach sequences and tracking.', category: 'COMMS', defaultEnabled: true },
  { name: 'WHATSAPP_INTEGRATION', label: 'WhatsApp Business Messaging', description: 'Send quotes, reminders, and updates via WhatsApp.', category: 'COMMS', defaultEnabled: true },
  { name: 'SYSTEM_REMINDERS', label: 'Optional System Reminders (Mail & Messaging)', description: 'Master toggle for task, meeting, quote, invoice, and SLA reminders.', category: 'COMMS', defaultEnabled: true },
  { name: 'VISUAL_WORKFLOWS', label: 'n8n-Style Visual Workflow Builder', description: 'Node-based automation canvas with triggers, branching, and webhooks.', category: 'AUTOMATION', defaultEnabled: true },
  { name: 'SOVEREIGN_AI_AGENTS', label: 'VPC-First Sovereign AI Agents', description: 'Grounded AI agents with PII redaction, autonomy matrix, and 1-click undo.', category: 'AUTOMATION', defaultEnabled: true },
  { name: 'ADVANCED_REPORTING', label: 'Custom Report Studio & Scheduled Digests', description: 'Self-serve BI builder across all 13 datasets with CSV & email schedules.', category: 'PLATFORM', defaultEnabled: true },
  { name: 'CUSTOM_MODULES', label: 'Custom Modules & Sandbox Promotions', description: 'Build custom objects, rollup fields, and promote changes safely.', category: 'PLATFORM', defaultEnabled: true },
  { name: 'CUSTOMER_PORTAL', label: 'External Customer Portal', description: 'Self-service portal for quotes, invoices, and support tickets.', category: 'PLATFORM', defaultEnabled: true },
  { name: 'MOBILE_APP', label: 'Field Mobile App Sync API', description: 'Allow offline-first mobile app sync access.', category: 'PLATFORM', defaultEnabled: true },
];

const CATEGORY_LABELS: Record<FeatureCategory, string> = {
  SALES: 'Sales & Pipeline',
  FINANCE: 'Finance, CPQ & Payments',
  COMMS: 'Communications & Reminders',
  AUTOMATION: 'Automations & AI',
  PLATFORM: 'Platform, BI & Portals',
};

interface WorkspaceBranding {
  workspaceName: string;
  accentColor: string;
  logoUrl: string;
  termLeads: string;
  termAccounts: string;
  termContacts: string;
  termDeals: string;
  termQuotes: string;
  termTickets: string;
}

const DEFAULT_BRANDING: WorkspaceBranding = {
  workspaceName: 'Nexus CRM',
  accentColor: '#2563eb',
  logoUrl: '',
  termLeads: 'Leads',
  termAccounts: 'Accounts',
  termContacts: 'Contacts',
  termDeals: 'Deals',
  termQuotes: 'Quotes',
  termTickets: 'Tickets',
};

const QUICK_CUSTOMIZERS = [
  { href: '/settings/schema-builder', title: 'Custom Modules & Schema', desc: 'Create custom objects, fields, rollups & layouts', icon: Database },
  { href: '/settings/notifications', title: 'Notifications & Reminders', desc: 'Toggle mail & messaging reminders for every event', icon: Bell },
  { href: '/settings/templates', title: 'Mail & Message Templates', desc: 'Design reusable email, SMS & document templates', icon: LayoutTemplate },
  { href: '/workflows', title: 'Visual Automation Studio', desc: 'Build n8n-style trigger, branch & webhook flows', icon: Workflow },
  { href: '/analytics/reports/builder', title: 'Custom Report Studio', desc: 'Build reports on any dataset with charts & schedules', icon: Sparkles },
  { href: '/settings/ai-agents', title: 'Sovereign AI Control Center', desc: 'Autonomy matrix, PII proxy & 1-click undo', icon: Bot },
];

export default function SystemCustomizationPage() {
  const accessToken = useAuthStore((s) => s.accessToken);
  const [tab, setTab] = useState<'features' | 'branding' | 'studio'>('features');
  const [flags, setFlags] = useState<FeatureFlag[]>([]);
  const [branding, setBranding] = useState<WorkspaceBranding>(DEFAULT_BRANDING);
  const [rawSettings, setRawSettings] = useState<Record<string, unknown>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const authHeaders = useCallback(
    (): Record<string, string> => (accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    [accessToken]
  );

  const loadedRef = useRef(false);
  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;

    Promise.all([
      fetch('/api/admin/flags', { headers: authHeaders(), cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({})),
      fetch('/api/admin/settings', { headers: authHeaders(), cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({})),
    ])
      .then(([flagJson, settingsJson]: [{ flags?: FeatureFlag[] }, { settings?: Record<string, unknown> }]) => {
        const existingMap = new Map<string, FeatureFlag>();
        for (const f of flagJson.flags ?? []) {
          existingMap.set(f.name, f);
        }
        const merged: FeatureFlag[] = FEATURE_CATALOG.map((item) => {
          const existing = existingMap.get(item.name);
          if (existing) return existing;
          return {
            name: item.name,
            description: item.description,
            enabled: item.defaultEnabled,
            tenants: [],
            users: '',
            rollout: item.defaultEnabled ? 100 : 0,
            modifiedBy: 'system',
            modifiedAt: new Date().toISOString(),
          };
        });
        // Preserve any custom flags created outside catalog
        for (const f of flagJson.flags ?? []) {
          if (!merged.some((m) => m.name === f.name)) merged.push(f);
        }
        setFlags(merged);

        if (settingsJson.settings) {
          setRawSettings(settingsJson.settings);
          const custom = settingsJson.settings.customization as Partial<WorkspaceBranding> | undefined;
          if (custom) {
            setBranding((prev) => ({ ...prev, ...custom }));
          }
        }
      })
      .finally(() => setLoading(false));
  }, [authHeaders]);

  const persistFlags = async (nextFlags: FeatureFlag[], prevFlags: FeatureFlag[]) => {
    setSaving(true);
    try {
      const res = await fetch('/api/admin/flags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ flags: nextFlags }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      window.dispatchEvent(new Event('nexus-navigation'));
      notify.success('Feature configuration saved');
    } catch {
      setFlags(prevFlags);
      notify.error('Failed to save feature configuration');
    } finally {
      setSaving(false);
    }
  };

  const toggleFeature = (name: string) => {
    const prev = flags;
    const next = flags.map((f) =>
      f.name === name
        ? { ...f, enabled: !f.enabled, rollout: !f.enabled ? 100 : 0, modifiedBy: 'admin', modifiedAt: new Date().toISOString() }
        : f
    );
    setFlags(next);
    void persistFlags(next, prev);
  };

  const applyPreset = (preset: 'all' | 'core_sales') => {
    const core = new Set(['SALES_PIPELINES', 'PRODUCT_CATALOG', 'EMAIL_SEQUENCES', 'SYSTEM_REMINDERS', 'ADVANCED_REPORTING']);
    const prev = flags;
    const next = flags.map((f) => {
      const enabled = preset === 'all' ? true : core.has(f.name);
      return { ...f, enabled, rollout: enabled ? 100 : 0, modifiedBy: 'admin', modifiedAt: new Date().toISOString() };
    });
    setFlags(next);
    void persistFlags(next, prev);
  };

  const saveBranding = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch('/api/admin/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          settings: {
            revision: rawSettings.revision,
            customization: branding,
          },
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setRawSettings((await res.json()).settings);
      window.dispatchEvent(new Event('nexus-navigation'));
      notify.success('Workspace branding & terminology saved');
    } catch (err) {
      notify.error('Failed to save branding', err instanceof Error ? err.message : undefined);
    } finally {
      setSaving(false);
    }
  };

  const flagByName = new Map(flags.map((f) => [f.name, f]));
  const enabledCount = FEATURE_CATALOG.filter((item) => flagByName.get(item.name)?.enabled).length;

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-on-surface">System &amp; Feature Customization</h1>
          <p className="mt-1 text-sm text-on-surface-variant">
            Turn CRM modules and features ON or OFF, customize branding &amp; terminology, and jump into schema, automation, and reporting studios.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={() => applyPreset('core_sales')}
            className="rounded-lg border border-outline-variant bg-surface px-3 py-1.5 text-xs font-semibold text-on-surface-variant hover:bg-surface-container-high"
          >
            Minimal Sales Preset
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => applyPreset('all')}
            className="rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-on-primary hover:opacity-90"
          >
            Enable All ({FEATURE_CATALOG.length})
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-outline-variant">
        {[
          { id: 'features' as const, label: `Modules & Features (${enabledCount}/${FEATURE_CATALOG.length})`, icon: Sliders },
          { id: 'branding' as const, label: 'Branding & Terminology', icon: Palette },
          { id: 'studio' as const, label: 'Platform Studios', icon: Blocks },
        ].map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-semibold transition-colors ${
                tab === t.id
                  ? 'border-primary text-primary'
                  : 'border-transparent text-on-surface-variant hover:text-on-surface'
              }`}
            >
              <Icon className="h-4 w-4" />
              {t.label}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="h-64 animate-pulse rounded-2xl bg-surface-container-highest" />
      ) : tab === 'features' ? (
        <div className="space-y-6">
          {(['SALES', 'FINANCE', 'COMMS', 'AUTOMATION', 'PLATFORM'] as FeatureCategory[]).map((cat) => {
            const items = FEATURE_CATALOG.filter((i) => i.category === cat);
            return (
              <section key={cat} className="overflow-hidden rounded-2xl border border-outline-variant bg-surface shadow-sm">
                <div className="border-b border-outline-variant bg-surface-container-low px-5 py-3 text-xs font-semibold uppercase tracking-wider text-on-surface-variant">
                  {CATEGORY_LABELS[cat]}
                </div>
                <ul className="divide-y divide-outline-variant">
                  {items.map((item) => {
                    const enabled = flagByName.get(item.name)?.enabled ?? item.defaultEnabled;
                    return (
                      <li key={item.name} className="flex items-center justify-between gap-4 px-5 py-3.5">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-semibold text-on-surface">{item.label}</span>
                            <code className="rounded bg-surface-container-high px-1.5 py-0.5 text-[10px] text-on-surface-variant">
                              {item.name}
                            </code>
                          </div>
                          <p className="mt-0.5 text-xs text-on-surface-variant">{item.description}</p>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          aria-label={`Toggle ${item.label}`}
                          disabled={saving}
                          onClick={() => toggleFeature(item.name)}
                          className={`relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full transition-colors ${
                            enabled ? 'bg-primary' : 'bg-surface-container-highest'
                          }`}
                        >
                          <span
                            className={`inline-block h-5 w-5 transform rounded-full bg-surface shadow transition-transform ${
                              enabled ? 'translate-x-5' : 'translate-x-1'
                            }`}
                          />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      ) : tab === 'branding' ? (
        <form onSubmit={(e) => void saveBranding(e)} className="space-y-6 rounded-2xl border border-outline-variant bg-surface p-6 shadow-sm">
          <div>
            <h2 className="text-base font-semibold text-on-surface">Workspace Identity</h2>
            <p className="text-xs text-on-surface-variant">Customize how your CRM workspace appears across dashboards, portals, and outbound emails.</p>
          </div>
          <div className="grid gap-4 md:grid-cols-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-semibold text-on-surface-variant">Workspace Display Name</span>
              <input
                value={branding.workspaceName}
                onChange={(e) => setBranding((b) => ({ ...b, workspaceName: e.target.value }))}
                className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-semibold text-on-surface-variant">Brand Accent Color</span>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={branding.accentColor}
                  onChange={(e) => setBranding((b) => ({ ...b, accentColor: e.target.value }))}
                  className="h-9 w-12 cursor-pointer rounded border border-outline-variant bg-surface p-0.5"
                />
                <input
                  value={branding.accentColor}
                  onChange={(e) => setBranding((b) => ({ ...b, accentColor: e.target.value }))}
                  className="flex-1 rounded-lg border border-outline-variant bg-surface px-3 py-2 font-mono text-sm"
                />
              </div>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-semibold text-on-surface-variant">Logo URL (optional)</span>
              <input
                value={branding.logoUrl}
                onChange={(e) => setBranding((b) => ({ ...b, logoUrl: e.target.value }))}
                placeholder="https://cdn.company.com/logo.svg"
                className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm"
              />
            </label>
          </div>

          <div className="border-t border-outline-variant pt-5">
            <h2 className="text-base font-semibold text-on-surface">Industry Terminology Renames</h2>
            <p className="text-xs text-on-surface-variant">Adapt standard CRM object labels to match your industry (e.g., Deals → Projects, Accounts → Hospitals).</p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2 md:grid-cols-3">
              {(
                [
                  ['termLeads', 'Leads Label'],
                  ['termAccounts', 'Accounts Label'],
                  ['termContacts', 'Contacts Label'],
                  ['termDeals', 'Deals Label'],
                  ['termQuotes', 'Quotes Label'],
                  ['termTickets', 'Tickets Label'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex flex-col gap-1">
                  <span className="text-xs font-semibold text-on-surface-variant">{label}</span>
                  <input
                    value={branding[key]}
                    onChange={(e) => setBranding((b) => ({ ...b, [key]: e.target.value }))}
                    className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm"
                  />
                </label>
              ))}
            </div>
          </div>

          <div className="flex justify-end border-t border-outline-variant pt-4">
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary hover:opacity-90 disabled:opacity-50"
            >
              {saving ? <Check className="h-4 w-4" /> : <Save className="h-4 w-4" />}
              Save Workspace Customization
            </button>
          </div>
        </form>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {QUICK_CUSTOMIZERS.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className="group rounded-2xl border border-outline-variant bg-surface p-5 shadow-sm transition-colors hover:border-primary/50 hover:bg-primary-container/10"
              >
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary-container text-primary">
                  <Icon className="h-5 w-5" />
                </div>
                <h3 className="mt-3 text-sm font-semibold text-on-surface group-hover:text-primary">{item.title}</h3>
                <p className="mt-1 text-xs text-on-surface-variant">{item.desc}</p>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
