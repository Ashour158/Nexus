'use client';
import { ModuleGate } from '@/components/layout/module-gate';
import { PermissionDenied } from '@/components/ui/permission-denied';


import { useContext } from 'react';
import { NavigationLocale, useWorkspaceLabel } from '@/components/layout/navigation-locale';

import { accessDenied } from '@/lib/access-denied';
import { useAuthStore } from '@/stores/auth.store';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import {
  ChevronLeft,
  ChevronRight,
  Megaphone,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Users,
} from 'lucide-react';
import {
  useCampaigns,
  type CampaignListFilters,
  type CampaignStatus,
  type CampaignType,
} from '@/hooks/use-campaigns';
import {
  CAMPAIGN_STATUSES,
  CAMPAIGN_TYPES,
  statusTone,
  typeTone,
} from '@/components/campaigns/campaign-ui';
import { ExportButton } from '@/components/export/ExportButton';
import {
  CRMCard,
  CRMEmptyState,
  CRMErrorState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';

const PAGE_SIZE = 20;

export default function CampaignsPage() {
  return <ModuleGate path="/campaigns"><CampaignsPageContent /></ModuleGate>;
}

function CampaignsPageContent() {
  const tr = useWorkspaceLabel();
  const locale = useContext(NavigationLocale);
  const create = useAuthStore(s => s.hasPermission('campaigns:create'));
  const exportAllowed = useAuthStore(s => s.hasPermission('data:export'));
  const [search, setSearch] = useState('');
  const [type, setType] = useState<CampaignType | ''>('');
  const [status, setStatus] = useState<CampaignStatus | ''>('');
  const [ownerId, setOwnerId] = useState('');
  const [page, setPage] = useState(1);

  const filters: CampaignListFilters = useMemo(
    () => ({
      search: search.trim() || undefined,
      type: type || undefined,
      status: status || undefined,
      ownerId: ownerId.trim() || undefined,
      page,
      limit: PAGE_SIZE,
    }),
    [search, type, status, ownerId, page]
  );

  const { data, isLoading, isError, error, refetch, isFetching } = useCampaigns(filters);
  const rows = data ?? [];

  // pagination meta is dropped by the envelope unwrapper, so infer "has next"
  // from whether the page came back full.
  const hasNext = rows.length === PAGE_SIZE;

  const running = rows.filter((c) => c.status === 'RUNNING').length;
  const scheduled = rows.filter((c) => c.status === 'SCHEDULED').length;
  const members = rows.reduce((sum, c) => sum + (c.memberCount ?? 0), 0);

  function resetPage<T>(setter: (v: T) => void) {
    return (v: T) => {
      setter(v);
      setPage(1);
    };
  }

  if (accessDenied(error)) return <PermissionDenied />;
  return (
    <CRMModuleShell>
      <CRMPageHeader
        eyebrow={tr('Marketing')}
        icon={Megaphone}
        title={tr('Campaigns')}
        description={tr('Plan, launch, and measure multi-channel marketing campaigns. Manage audience membership and track engagement funnels end to end.')}
        metrics={
          <CRMMetricGrid>
            <CRMMetricCard icon={Megaphone} label={tr('On page')} value={rows.length} tone="blue" />
            <CRMMetricCard icon={Play} label={tr('Running')} value={running} tone="emerald" />
            <CRMMetricCard icon={Send} label={tr('Scheduled')} value={scheduled} tone="amber" />
            <CRMMetricCard icon={Users} label={tr('Members')} value={members} tone="slate" />
          </CRMMetricGrid>
        }
        actions={
          <>
            <Link className="text-sm font-semibold hover:underline" href="/campaigns/segments">{tr('Segments')}</Link>
            <Link className="text-sm font-semibold hover:underline" href="/campaigns/journeys">{tr('Journeys')}</Link>
            <Link className="text-sm font-semibold hover:underline" href="/campaigns/attribution">{tr('Attribution')}</Link>
            {exportAllowed && <ExportButton module="campaigns" />}
            <button
              type="button"
              onClick={() => void refetch()}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low"
            >
              <RefreshCw className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} />
              {tr('Refresh')}
            </button>
            {create && <Link
              href="/campaigns/new"
              className="inline-flex h-10 items-center gap-2 rounded-lg bg-[#4f46e5] px-4 text-sm font-bold text-white hover:bg-[#4f46e5]"
            >
              <Plus className="h-4 w-4" />
              {tr('New campaign')}
            </Link>}
          </>
        }
      />

      <CRMToolbar>
        <div className="grid w-full gap-3 lg:grid-cols-[1.4fr_180px_180px_1fr]">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
            <input
              value={search}
              onChange={(e) => resetPage(setSearch)(e.target.value)}
              placeholder={tr('Search name or subject')}
              className="h-11 w-full rounded-lg border border-outline-variant bg-surface-container-low pl-9 pr-3 text-sm text-on-surface outline-none focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
            />
          </div>
          <select
            value={type}
            aria-label={tr('Filter by campaign type')}
            onChange={(e) => resetPage(setType)(e.target.value as CampaignType | '')}
            className="h-11 rounded-lg border border-outline-variant bg-surface px-3 text-sm text-on-surface outline-none focus:border-primary focus:ring-2 focus:ring-primary/30"
          >
            <option value="">{tr('All types')}</option>
            {CAMPAIGN_TYPES.map((t) => (
              <option key={t} value={t}>
                {tr(t)}
              </option>
            ))}
          </select>
          <select
            value={status}
            aria-label={tr('Filter by campaign status')}
            onChange={(e) => resetPage(setStatus)(e.target.value as CampaignStatus | '')}
            className="h-11 rounded-lg border border-outline-variant bg-surface px-3 text-sm text-on-surface outline-none focus:border-primary focus:ring-2 focus:ring-primary/30"
          >
            <option value="">{tr('All statuses')}</option>
            {CAMPAIGN_STATUSES.map((s) => (
              <option key={s} value={s}>
                {tr(s)}
              </option>
            ))}
          </select>
          <input
            value={ownerId}
            onChange={(e) => resetPage(setOwnerId)(e.target.value)}
            placeholder={tr('Filter by owner id')}
            className="h-11 rounded-lg border border-outline-variant bg-surface-container-low px-3 text-sm text-on-surface outline-none focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
          />
        </div>
      </CRMToolbar>

      {isError ? (
        <CRMErrorState
          title={tr('Unable to load campaigns')}
          description={tr('The campaign service did not respond. Check your session and try again.')}
          action={
            <button
              type="button"
              onClick={() => void refetch()}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-error/30 bg-surface px-4 text-sm font-bold text-error hover:bg-error-container"
            >
              <RefreshCw className="h-4 w-4" />
              {tr('Retry')}
            </button>
          }
        />
      ) : (
        <CRMCard title={tr('Campaign registry')} padded={false}>
          <CRMTableShell className="rounded-none border-0 shadow-none">
            <table className="w-full min-w-[820px] text-start text-sm">
              <thead className="bg-surface-container-low text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                <tr>
                  <th className="px-5 py-3">{tr('Name')}</th>
                  <th className="px-5 py-3">{tr('Type')}</th>
                  <th className="px-5 py-3">{tr('Status')}</th>
                  <th className="px-5 py-3">{tr('Members')}</th>
                  <th className="px-5 py-3">{tr('Scheduled')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {rows.map((row) => (
                  <tr key={row.id} className="hover:bg-surface-container-low">
                    <td className="px-5 py-4">
                      <Link
                        href={`/campaigns/${row.id}`}
                        className="font-bold text-on-surface hover:text-[#4f46e5]"
                      >
                        {row.name}
                      </Link>
                      {row.subject ? (
                        <p className="mt-1 truncate text-xs text-on-surface-variant">{row.subject}</p>
                      ) : null}
                    </td>
                    <td className="px-5 py-4">
                      <CRMStatusBadge tone={typeTone(row.type)}>{tr(row.type)}</CRMStatusBadge>
                    </td>
                    <td className="px-5 py-4">
                      <CRMStatusBadge tone={statusTone(row.status)}>{tr(row.status)}</CRMStatusBadge>
                    </td>
                    <td className="px-5 py-4 text-on-surface-variant">{row.memberCount ?? 0}</td>
                    <td className="px-5 py-4 text-on-surface-variant">
                      {row.scheduledAt
                        ? new Date(row.scheduledAt).toLocaleString(locale)
                        : '—'}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={5}>
                      <CRMEmptyState
                        icon={Megaphone}
                        title={tr(isLoading ? 'Loading campaigns…' : 'No campaigns found')}
                        description={tr('Create your first campaign to start engaging leads and contacts.')}
                        action={
                          !isLoading && create ? (
                            <Link
                              href="/campaigns/new"
                              className="inline-flex h-10 items-center gap-2 rounded-lg bg-[#4f46e5] px-4 text-sm font-bold text-white hover:bg-[#4f46e5]"
                            >
                              <Plus className="h-4 w-4" />
                              {tr('New campaign')}
                            </Link>
                          ) : undefined
                        }
                      />
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </CRMTableShell>
        </CRMCard>
      )}

      {(page > 1 || hasNext) && rows.length > 0 ? (
        <div className="flex items-center justify-between">
          <p className="text-sm text-on-surface-variant">{tr('Page')} {page}</p>
          <div className="inline-flex gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="inline-flex h-10 items-center gap-1 rounded-lg border border-outline-variant bg-surface px-3 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
              {tr('Prev')}
            </button>
            <button
              type="button"
              disabled={!hasNext}
              onClick={() => setPage((p) => p + 1)}
              className="inline-flex h-10 items-center gap-1 rounded-lg border border-outline-variant bg-surface px-3 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low disabled:opacity-50"
            >
              {tr('Next')}
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      ) : null}
    </CRMModuleShell>
  );
}
