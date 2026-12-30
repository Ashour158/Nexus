'use client';

import { AccountSaveFeedback } from './account-save-feedback';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { useTerm } from '@/hooks/use-terms';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { CompanyMark } from '@/components/deals/record-marks';
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { Building2, List, Map as MapIcon, Search, ShieldCheck, TrendingUp, Users } from 'lucide-react';
import type { Account } from '@nexus/shared-types';
import { useRouter } from 'next/navigation';
import { industries as standardIndustries } from '@/lib/profile-options';
import { formatCurrency, formatDate } from '@/lib/format';

const AccountMapView = dynamic(() => import('./map-view'), { ssr: false, loading: () => <div className="p-10 text-center text-sm text-on-surface-variant">Loading map…</div> });
import { useAuthStore } from '@/stores/auth.store';
import { ImportButton } from '@/components/export/ImportButton';
import { ExportButton } from '@/components/export/ExportButton';
import {
  accountKeys,
  useAccounts,
  useUpdateAccount,
  type AccountListFilters,
} from '@/hooks/use-accounts';
import { useUsers } from '@/hooks/use-users';
import { TableSkeleton } from '@/components/ui/skeleton';
import { ColumnChooser, useColumnVisibility } from '@/components/ui/column-chooser';
import {
  CRMModuleShell,
  CRMEmptyState,
  CRMErrorState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';
import { EditableCell, EditableSelectCell } from '@/components/ui/editable-cell';
import { BulkActionBar } from '@/components/crm/BulkActionBar';
import { SavedViewsControl } from '@/components/crm/SavedViewsControl';

/**
 * Accounts list page. Mirrors the contacts page: filterable table with a
 * detail slide-over that exposes tabs for info / contacts / deals / activity
 * timeline (all wired to the existing `use-accounts` hooks).
 */


type ViewMode = 'list' | 'map';
type AccountWithGeo = Omit<Account, 'status'> & {
  lat?: number | null;
  lng?: number | null;
  status: 'ACTIVE' | 'INACTIVE' | 'AT_RISK' | 'CHURNED';
};

const TIERS: Array<Account['tier']> = ['SMB', 'MID_MARKET', 'ENTERPRISE', 'STRATEGIC'];

type BadgeTone = 'blue' | 'emerald' | 'amber' | 'orange' | 'rose' | 'slate';

function tierTone(tier: Account['tier']): BadgeTone {
  switch (tier) {
    case 'STRATEGIC':
      return 'orange';
    case 'ENTERPRISE':
      return 'blue';
    case 'MID_MARKET':
      return 'emerald';
    default:
      return 'slate';
  }
}

function statusTone(status: Account['status']): BadgeTone {
  switch (status) {
    case 'ACTIVE':
      return 'emerald';
    case 'AT_RISK':
      return 'amber';
    case 'CHURNED':
      return 'rose';
    default:
      return 'slate';
  }
}

export default function AccountsPage(): ReactElement {
  const uiLabel = useWorkspaceLabel();
  const pluralName = useTerm('termAccounts', 'Accounts');
  const itemName = pluralName.replace(/s$/i, '').toLowerCase();
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const [isHydrated, setIsHydrated] = useState(false);

  const [search, setSearch] = useState('');
  const [industry, setIndustry] = useState('');
  const [tier, setTier] = useState<AccountListFilters['tier'] | ''>('');
  const [ownerId, setOwnerId] = useState('');
  const [page, setPage] = useState(1);
  const router = useRouter();
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [mapAccount, setMapAccount] = useState<AccountWithGeo | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const accountCols = useColumnVisibility('accounts', [
    { key: 'name', label: 'Name' },
    { key: 'industry', label: 'Industry' },
    { key: 'arr', label: 'Annual revenue' },
    { key: 'tier', label: 'Tier' },
    { key: 'owner', label: 'Owner' },
    { key: 'status', label: 'Status' },
    { key: 'created', label: 'Created' },
  ]);

  const { data, isLoading, isError, error } = useAccounts({
    portfolio: true,
    search: search || undefined,
    industry: industry || undefined,
    tier: tier || undefined,
    ownerId: ownerId || undefined,
    page,
    limit: 25,
  });
  const users = useUsers();

  const accounts = useMemo(() => data?.data ?? [], [data]);

  const ownerMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const u of users.data?.data ?? []) {
      m.set(u.id, `${u.firstName} ${u.lastName}`);
    }
    return m;
  }, [users.data]);

  const accountStats = data?.portfolio;
  const industries = accountStats?.industries ?? [];
  const revenue = accountStats?.revenue;
  const revenueLabel = revenue?.map(r => formatCurrency(r.amount, r.currency)).join(' · ') || '—';
  const industryOptions = [{ label: 'Unspecified', value: '' }, ...standardIndustries,
    ...industries.filter(value => !standardIndustries.some(o => o.value === value)).map(value => ({ value, label: value }))];

  const canRead = hasPermission('accounts:read');
  const canUpdate = hasPermission('accounts:update');
  const updateAccount = useUpdateAccount();

  useEffect(() => {
    setIsHydrated(true);
  }, []);

  // Clear bulk selection whenever the visible result set changes, so bulk
  // actions never target rows from a previous page/filter.
  useEffect(() => {
    setSelectedIds([]);
  }, [page, search, industry, tier, ownerId]);

  if (!isHydrated) {
    return (
      <div className="rounded-lg border border-outline-variant bg-surface p-4">
        <TableSkeleton rows={6} cols={7} />
      </div>
    );
  }

  if (!canRead) {
    return (
      <div className="rounded-lg border border-warning/30 bg-warning-container p-6 text-sm text-on-warning-container">
        {uiLabel("You do not have permission to view accounts.")}
      </div>
    );
  }

  return (
    <CRMModuleShell>
      <AccountSaveFeedback update={updateAccount} />
      <CRMPageHeader
        icon={Building2}
        title={uiLabel(pluralName)}
        description={uiLabel("Review account health, ownership and annual revenue.")}
        actions={
          <>
            {hasPermission('accounts:create') && <Link href="/accounts/new" className="inline-flex h-9 items-center rounded-lg bg-primary px-4 text-sm font-bold text-on-primary">{uiLabel('New ' + itemName)}</Link>}
            <ImportButton module="accounts" />
            <ExportButton module="accounts" visible={accounts} selectedIds={selectedIds} />
            <SavedViewsControl
              entityType="account"
              currentFilters={{ search, industry, tier, ownerId }}
              onApply={(filters) => {
                setPage(1);
                setSearch(typeof filters.search === 'string' ? filters.search : '');
                setIndustry(typeof filters.industry === 'string' ? filters.industry : '');
                setTier((filters.tier as AccountListFilters['tier']) ?? '');
                setOwnerId(typeof filters.ownerId === 'string' ? filters.ownerId : '');
              }}
            />
            <Link
              href="/accounts/duplicates"
              className="inline-flex h-9 items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface transition hover:bg-surface-container-low"
            >
              {uiLabel("Duplicates")}
            </Link>
          </>
        }
        metrics={
          isError || !accountStats ? <p role="status">{isLoading ? 'Loading totals…' : 'Totals unavailable'}</p> : <CRMMetricGrid>
            <CRMMetricCard icon={TrendingUp} label={uiLabel("Customer annual revenue")} value={revenueLabel} note={accountStats.missingCurrency ? accountStats.missingCurrency + ' without currency excluded' : 'All matching accounts'} />
            <CRMMetricCard icon={ShieldCheck} label={uiLabel("Strategic")} value={accountStats.strategic ?? '—'} note="High-priority accounts" tone="orange" />
            <CRMMetricCard icon={Users} label={uiLabel("Active")} value={accountStats.activeCount ?? '—'} note="Accounts in motion" tone="emerald" />
            <CRMMetricCard icon={Building2} label={uiLabel("At Risk")} value={accountStats.atRisk ?? '—'} note="Need attention" tone="amber" />
          </CRMMetricGrid>
        }
      />

      <CRMToolbar>
        <CRMSegmentedControl<ViewMode>
          value={viewMode}
          options={[
            { value: 'list', label: 'List', icon: List },
            { value: 'map', label: 'Map', icon: MapIcon },
          ]}
          onChange={setViewMode}
        />
        <ColumnChooser
          allColumns={accountCols.allColumns}
          visibleKeys={accountCols.visibleKeys}
          onChange={accountCols.setVisibleKeys}
          onReset={accountCols.reset}
        />
      </CRMToolbar>

      <section aria-label={uiLabel("Company filters")}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(230px,1.5fr)_repeat(3,minmax(140px,1fr))]">
        <label className="relative block">
          <span className="sr-only">{uiLabel("Search")} {pluralName.toLowerCase()}</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
        <input
          type="search"
          value={search}
          onChange={(e) => {
            setPage(1);
            setSearch(e.target.value);
          }}
          placeholder={uiLabel('Search ' + itemName + ' name…')}
          className="h-11 w-full rounded-lg border border-outline-variant bg-surface-container-high pl-10 pr-3 text-sm text-on-surface outline-none transition focus:border-primary/40 focus:bg-surface focus:ring-2 focus:ring-primary/30"
        />
        </label>
        <select
          value={industry}
          aria-label={uiLabel("Filter by industry")}
          onChange={(e) => {
            setPage(1);
            setIndustry(e.target.value);
          }}
          className="h-11 rounded-lg border border-outline-variant bg-surface px-3 text-sm text-on-surface outline-none focus:border-primary/40 focus:ring-2 focus:ring-primary/30"
        >
          <option value="">{uiLabel("All industries")}</option>
          {industries.map((i) => (
            <option key={i} value={i}>
              {i}
            </option>
          ))}
        </select>
        <select
          value={tier}
          aria-label={uiLabel("Filter by tier")}
          onChange={(e) => {
            setPage(1);
            setTier(e.target.value as AccountListFilters['tier'] | '');
          }}
          className="h-11 rounded-lg border border-outline-variant bg-surface px-3 text-sm text-on-surface outline-none focus:border-primary/40 focus:ring-2 focus:ring-primary/30"
        >
          <option value="">{uiLabel("All tiers")}</option>
          {TIERS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <select
          value={ownerId}
          aria-label={uiLabel("Filter by owner")}
          onChange={(e) => {
            setPage(1);
            setOwnerId(e.target.value);
          }}
          className="h-11 rounded-lg border border-outline-variant bg-surface px-3 text-sm text-on-surface outline-none focus:border-primary/40 focus:ring-2 focus:ring-primary/30"
        >
          <option value="">{uiLabel("All owners")}</option>
          {(users.data?.data ?? []).map((u) => (
            <option key={u.id} value={u.id}>
              {u.firstName} {u.lastName}
            </option>
          ))}
        </select>
        </div>
      </section>

      {isLoading ? (
        <CRMTableShell>
          <TableSkeleton rows={8} cols={7} />
        </CRMTableShell>
      ) : isError ? (
        <CRMErrorState
          title={uiLabel("Failed to load accounts")}
          description={error instanceof Error ? error.message : 'Unknown error'}
        />
      ) : accounts.length === 0 ? (
        <CRMTableShell>
          <CRMEmptyState
            icon={Building2}
            title={'No ' + pluralName.toLowerCase() + ' yet'}
            description={uiLabel("Manage business and individual customers here.")}
            action={hasPermission('accounts:create') && (
              <Link
                href="/accounts/new"
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-bold text-on-primary transition hover:opacity-90"
              >
                {uiLabel("Add Account")}
              </Link>
            )}
          />
        </CRMTableShell>
      ) : viewMode === 'map' ? (
        <CRMTableShell>
          <AccountMapView
            accounts={accounts as AccountWithGeo[]}
            mapAccount={mapAccount}
            onMapAccountChange={setMapAccount}
          />
        </CRMTableShell>
      ) : (
        <CRMTableShell>
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-surface-container-low text-start text-xs uppercase tracking-wider text-on-surface-variant">
              <tr>
                <th className="px-4 py-2 w-8">
                  <input
                    type="checkbox"
                    aria-label={uiLabel("Select all")}
                    className="rounded border-outline-variant"
                    checked={accounts.length > 0 && selectedIds.length === accounts.length}
                    ref={(el) => {
                      if (el) el.indeterminate = selectedIds.length > 0 && selectedIds.length < accounts.length;
                    }}
                    onChange={(e) =>
                      setSelectedIds(e.target.checked ? accounts.map((a) => a.id) : [])
                    }
                  />
                </th>
                {accountCols.visibleKeys.includes('name') ? <th className="px-4 py-2">{uiLabel("Name")}</th> : null}
                {accountCols.visibleKeys.includes('industry') ? <th className="px-4 py-2">{uiLabel("Industry")}</th> : null}
                {accountCols.visibleKeys.includes('arr') ? <th className="px-4 py-2">{uiLabel("Annual revenue")}</th> : null}
                {accountCols.visibleKeys.includes('tier') ? <th className="px-4 py-2">{uiLabel("Tier")}</th> : null}
                {accountCols.visibleKeys.includes('owner') ? <th className="px-4 py-2">{uiLabel("Owner")}</th> : null}
                {accountCols.visibleKeys.includes('status') ? <th className="px-4 py-2">{uiLabel("Status")}</th> : null}
                {accountCols.visibleKeys.includes('created') ? <th className="px-4 py-2">{uiLabel("Created")}</th> : null}
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {accounts.map((a) => (
                <tr
                  key={a.id + a.updatedAt}
                  onClick={() => router.push(`/accounts/${a.id}`)}
                  className="cursor-pointer hover:bg-surface-container-low"
                >
                  <td className="px-4 py-2" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label={`Select ${a.name}`}
                      className="rounded border-outline-variant"
                      checked={selectedIds.includes(a.id)}
                      onChange={(e) =>
                        setSelectedIds((prev) =>
                          e.target.checked ? [...prev, a.id] : prev.filter((id) => id !== a.id)
                        )
                      }
                    />
                  </td>
                  {accountCols.visibleKeys.includes('name') ? (
                    <td className="px-4 py-2 font-medium text-on-surface">
                      <EditableCell value={a.name} onSave={(v) => updateAccount.mutate({ id: a.id, tenantId: a.tenantId, ifMatch: a.updatedAt, data: { name: v } })} disabled={!canUpdate || updateAccount.isPending || updateAccount.uncertain}>
                        <Link
                          href={`/accounts/${a.id}`}
                          className="inline-flex items-center gap-2.5 font-semibold text-on-surface hover:underline"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <CompanyMark name={a.name} />{a.name}
                        </Link>
                      </EditableCell>
                    </td>
                  ) : null}
                  {accountCols.visibleKeys.includes('industry') ? (
                    <td className="px-4 py-2 text-on-surface-variant">
                      <EditableSelectCell options={industryOptions} value={a.industry ?? ''} onSave={(v) => updateAccount.mutate({ id: a.id, tenantId: a.tenantId, ifMatch: a.updatedAt, data: { industry: v || null } })} disabled={!canUpdate || updateAccount.isPending || updateAccount.uncertain}>
                        {a.industry ?? '—'}
                      </EditableSelectCell>
                    </td>
                  ) : null}
                  {accountCols.visibleKeys.includes('arr') ? (
                    <td className="px-4 py-2 text-on-surface-variant">
                      <EditableCell
                        value={a.annualRevenue ? String(a.annualRevenue) : ''}
                        onSave={(v) => {
                          const num = Number(v);
                          if (!Number.isNaN(num)) updateAccount.mutate({ id: a.id, tenantId: a.tenantId, ifMatch: a.updatedAt, data: { annualRevenue: v.trim() ? num : null } });
                        }}
                        disabled={!canUpdate || updateAccount.isPending || updateAccount.uncertain}
                      >
                        {a.annualRevenue != null && a.currency ? formatCurrency(a.annualRevenue, a.currency) : '—'}
                      </EditableCell>
                    </td>
                  ) : null}
                  {accountCols.visibleKeys.includes('tier') ? (
                    <td className="px-4 py-2">
                      {a.accountKind === 'INDIVIDUAL' ? 'Individual' : <EditableSelectCell
                        value={a.tier}
                        options={[
                          { label: 'SMB', value: 'SMB' },
                          { label: 'Mid Market', value: 'MID_MARKET' },
                          { label: 'Enterprise', value: 'ENTERPRISE' },
                          { label: 'Strategic', value: 'STRATEGIC' },
                        ]}
                        onSave={(v) => updateAccount.mutate({ id: a.id, tenantId: a.tenantId, ifMatch: a.updatedAt, data: { tier: v } })}
                        disabled={!canUpdate || updateAccount.isPending || updateAccount.uncertain}
                      >
                        <CRMStatusBadge tone={tierTone(a.tier)}>{a.tier || '—'}</CRMStatusBadge>
                      </EditableSelectCell>}
                    </td>
                  ) : null}
                  {accountCols.visibleKeys.includes('owner') ? (
                    <td className="px-4 py-2 text-on-surface-variant">
                      <EditableSelectCell
                        value={a.ownerId}
                        options={(users.data?.data ?? []).map((u) => ({ label: `${u.firstName} ${u.lastName}`, value: u.id }))}
                        onSave={(v) => updateAccount.mutate({ id: a.id, tenantId: a.tenantId, ifMatch: a.updatedAt, data: { ownerId: v } })}
                        disabled={!canUpdate || updateAccount.isPending || updateAccount.uncertain}
                      >
                        {ownerMap.get(a.ownerId) ?? 'Unavailable'}
                      </EditableSelectCell>
                    </td>
                  ) : null}
                  {accountCols.visibleKeys.includes('status') ? (
                    <td className="px-4 py-2">
                      <EditableSelectCell
                        value={a.status}
                        options={[
                          { label: 'Active', value: 'ACTIVE' },
                          { label: 'Inactive', value: 'INACTIVE' },
                          { label: 'At Risk', value: 'AT_RISK' },
                          { label: 'Churned', value: 'CHURNED' },
                        ]}
                        onSave={(v) => updateAccount.mutate({ id: a.id, tenantId: a.tenantId, ifMatch: a.updatedAt, data: { status: v } })}
                        disabled={!canUpdate || updateAccount.isPending || updateAccount.uncertain}
                      >
                        <CRMStatusBadge tone={statusTone(a.status)}>{a.status || '—'}</CRMStatusBadge>
                      </EditableSelectCell>
                    </td>
                  ) : null}
                  {accountCols.visibleKeys.includes('created') ? (
                    <td className="px-4 py-2 text-on-surface-variant">
                      {formatDate(a.createdAt)}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>

          {data ? (
            <div className="flex items-center justify-between border-t border-outline-variant px-4 py-2 text-xs text-on-surface-variant">
              <span>
                {uiLabel("Page")} {data.page} {uiLabel("of")} {data.totalPages} · {data.total} {uiLabel("total")}
              </span>
              <div className="flex gap-1">
                <button
                  type="button"
                  className="rounded border border-outline-variant px-2 py-1 disabled:opacity-50"
                  disabled={!data.hasPrevPage}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  {uiLabel("Prev")}
                </button>
                <button
                  type="button"
                  className="rounded border border-outline-variant px-2 py-1 disabled:opacity-50"
                  disabled={!data.hasNextPage}
                  onClick={() => setPage((p) => p + 1)}
                >
                  {uiLabel("Next")}
                </button>
              </div>
            </div>
          ) : null}
        </CRMTableShell>
      )}

      <BulkActionBar
        entityType="account"
        selectedIds={selectedIds}
        onClear={() => setSelectedIds([])}
        queryKey={[...accountKeys.lists()]}
        ownerOptions={(users.data?.data ?? []).map((u) => ({ id: u.id, name: `${u.firstName} ${u.lastName}` }))}
      />
    </CRMModuleShell>
  );
}
