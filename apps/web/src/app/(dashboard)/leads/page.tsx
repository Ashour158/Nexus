'use client';
import { useWorkspaceDate } from '@/hooks/use-workspace-date';

import { memberLabel } from '@/lib/member-label';
import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { useConfirm } from '@/hooks/use-confirm';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import Link from 'next/link';
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  BarChart3,
  Briefcase,
  CheckCircle2,
  Filter,
  GripVertical,
  LayoutGrid,
  ListChecks,
  Search,
  Sparkles,
  Target,
  UserPlus,
  Users,
} from 'lucide-react';
import type { LeadStatusLiteral } from '@nexus/shared-types';
import type { UpdateLeadInput } from '@nexus/validation';
import { cn } from '@/lib/cn';

import { api } from '@/lib/api-client';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';
import { useUiStore } from '@/stores/ui.store';
import {
  type DeskLead as Lead,
  useLeadReceipt,
  useConvertLead,
  useLeads,
  useUpdateLead,
  useUpdateLeadStatus,
} from '@/hooks/use-leads';
import { useUsers } from '@/hooks/use-users';
import { TableSkeleton } from '@/components/ui/skeleton';
import { SavedViewsControl } from '@/components/crm/SavedViewsControl';
import { ExportButton } from '@/components/export/ExportButton';
import { ImportButton } from '@/components/export/ImportButton';
import { ColumnChooser, useColumnVisibility } from '@/components/ui/column-chooser';
import { EnrollInCadence } from '@/components/cadences/EnrollInCadence';
import { EditableCell, EditableSelectCell } from '@/components/ui/editable-cell';
import {
  CRMEmptyState,
  CRMErrorState,
  CRMFilterPills,
  CRMMetricCard,
  CRMMetricGrid,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';

const STATUS_COLUMNS: Array<{ id: LeadStatusLiteral; label: string; hint: string }> = [
  { id: 'NEW', label: 'New', hint: 'Fresh capture' },
  { id: 'ASSIGNED', label: 'Assigned', hint: 'Owner assigned' },
  { id: 'WORKING', label: 'Working', hint: 'Active follow-up' },
  { id: 'QUALIFIED', label: 'Qualified', hint: 'Ready to convert' },
  { id: 'CONVERTED', label: 'Converted', hint: 'CRM record created' },
  { id: 'UNQUALIFIED', label: 'Disqualified', hint: 'Closed out' },
];

const STATUS_OPTIONS = STATUS_COLUMNS.map((status) => ({
  label: status.label,
  value: status.id,
}));

function scoreColor(score: number): string {
  if (score >= 80) return 'bg-success text-on-success';
  if (score >= 60) return 'bg-warning text-on-warning';
  if (score >= 40) return 'bg-tertiary text-on-tertiary';
  return 'bg-surface-container-highest text-on-surface-variant';
}

type BadgeTone = 'blue' | 'emerald' | 'amber' | 'orange' | 'rose' | 'slate';

function statusTone(status: LeadStatusLiteral): BadgeTone {
  if (status === 'CONVERTED') return 'emerald';
  if (status === 'QUALIFIED') return 'blue';
  if (status === 'UNQUALIFIED') return 'rose';
  if (status === 'WORKING') return 'amber';
  return 'slate';
}

function displayName(lead: Lead): string {
  return `${lead.firstName} ${lead.lastName}`.trim();
}

function initials(lead: Lead): string {
  return `${lead.firstName?.[0] ?? ''}${lead.lastName?.[0] ?? ''}`.toUpperCase() || 'LD';
}

type DeskView = { search: string; page: number; statusFilter: 'ALL' | LeadStatusLiteral; queue: '' | 'overdue' | 'unassigned' };
type DeskRow = Lead & { gdprConsent?: boolean; doNotContact?: boolean; ownerName?: string };

function RoutingNote({ lead, owner }: { lead: DeskRow; owner?: boolean }) {
  const { display } = useWorkspaceDate();
  const uiLabel = useWorkspaceLabel();
  const due = lead.firstTouchDueAt && !lead.firstTouchComplete && !['CONVERTED','UNQUALIFIED'].includes(lead.status)
    ? new Date(lead.firstTouchDueAt) : null;
  return (
    <div className="mt-1 max-w-64 space-y-1 whitespace-normal text-xs text-on-surface-variant">
      {owner && <p className="font-medium">{lead.needsAssignment ? 'Custodian' : 'Owner'} · {lead.ownerName}</p>}
      {lead.needsAssignment && <p className="font-bold text-warning">{uiLabel("Unassigned")}</p>}
      {lead.assignmentReason && <p>{lead.assignmentReason}</p>}
      {due && <p className={due.getTime() < Date.now() ? 'font-semibold text-error' : ''}>
        {due.getTime() < Date.now() ? 'First touch overdue' : 'First touch due'} · {display(due)}
      </p>}
      {lead.firstTouchComplete && lead.responseRecorded != null && <p>
        {lead.responseRecorded ? 'Response logged' + (lead.firstResponseAt ? ' · ' + display(lead.firstResponseAt) : '')
          : 'Outreach logged · No response recorded'}
      </p>}
      {lead.firstTouchComplete && <p className={lead.firstTouchLate ? 'text-warning' : ''}>
        {uiLabel("First touch complete")}{!lead.firstTouchDueAt ? '' : lead.firstTouchLate == null ? ' · Timing unknown' : lead.firstTouchLate ? ' · Late' : ' · On time'}
        {lead.firstTouchAt && ' · ' + display(lead.firstTouchAt)}
      </p>}
    </div>
  );
}

function LeadCard({ lead }: { lead: Lead }): ReactElement {
  const { attributes, listeners, setNodeRef, transform, isDragging } =
    useDraggable({ id: lead.id });
  const style = transform
    ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` }
    : undefined;

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      className={cn(
        'cursor-grab rounded-lg border border-outline-variant bg-surface p-4 shadow-card transition hover:border-primary/40 hover:shadow-elevated',
        isDragging && 'opacity-50'
      )}
    >
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary-container text-xs font-semibold text-primary">
          {initials(lead)}
        </div>
        <div className="min-w-0 flex-1">
          <Link href={'/leads/' + lead.id} className="block truncate text-sm font-bold text-on-surface hover:underline">{displayName(lead)}</Link>
          <div className="truncate text-xs text-on-surface-variant">{lead.company ?? 'No account yet'}</div>
        </div>
        <GripVertical className="h-4 w-4 shrink-0 text-outline" />
      </div>
      <RoutingNote lead={lead} owner />
      <div className="mt-4 flex items-center justify-between gap-2">
        <span className={cn('inline-flex h-7 min-w-9 items-center justify-center rounded px-2 text-xs font-semibold', scoreColor(lead.score))}>
          {lead.score}
        </span>
        <span className="truncate text-xs font-medium text-on-surface-variant">{lead.source ?? 'OTHER'}</span>
      </div>
    </div>
  );
}

function KanbanColumn({
  status,
  label,
  hint,
  leads,
  canDrag,
  total,
}: {
  status: LeadStatusLiteral;
  label: string;
  hint: string;
  leads: Lead[];
  canDrag: boolean;
  total: number;
}): ReactElement {
  const uiLabel = useWorkspaceLabel();
  const { setNodeRef, isOver } = useDroppable({ id: status });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        'flex min-h-[520px] w-80 shrink-0 flex-col rounded-xl border bg-surface-container-low p-3',
        isOver ? 'border-primary bg-primary-container' : 'border-outline-variant'
      )}
    >
      <div className="mb-3 flex items-start justify-between gap-3 px-1">
        <div>
          <div className="text-sm font-semibold text-on-surface">{uiLabel(label)}</div>
          <div className="mt-0.5 text-xs text-on-surface-variant">{hint}</div>
        </div>
        <span className="rounded-lg bg-surface px-2.5 py-1 text-xs font-bold text-on-surface-variant shadow-card">
          {leads.length} / {total}
        </span>
      </div>
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto pe-1">
        {leads.length === 0 ? (
          <div className="rounded-lg border border-dashed border-outline-variant bg-surface/70 p-6 text-center text-xs text-on-surface-variant">
            {total ? 'More leads on other pages' : 'No matching leads'}
          </div>
        ) : canDrag ? (
          leads.map((lead) => <LeadCard key={lead.id} lead={lead} />)
        ) : (
          leads.map((lead) => (
            <div key={lead.id} className="rounded-lg border border-outline-variant bg-surface p-4 text-sm">
              <Link href={'/leads/' + lead.id} className="block truncate font-bold text-on-surface hover:underline">{displayName(lead)}</Link>
              <RoutingNote lead={lead} owner />
              <div className="truncate text-xs text-on-surface-variant">{lead.company ?? 'No account yet'}</div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export default function LeadsPage(): ReactElement {
  const uiLabel = useWorkspaceLabel();
  const viewMode = useUiStore((s) => s.leadsViewMode);
  const setViewMode = useUiStore((s) => s.setLeadsViewMode);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const qc = useQueryClient();
  const { confirm, ConfirmDialog } = useConfirm();

  const tenant = useAuthStore(s => s.tenantId);
  const rep = useAuthStore(s => s.userId);
  // Keep the rep's place on return from a call. Leave search text out of URLs.
  const deskKey = ['lead-desk-position', tenant, rep];
  const [view, setView] = useState<DeskView>(() => qc.getQueryData<DeskView>(deskKey)
    ?? { search: '', page: 1, statusFilter: 'ALL', queue: '' });
  const { search, statusFilter, page, queue } = view;
  const [query, setQuery] = useState(search);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('queue') === 'unassigned') {
      setView({ search: '', page: 1, statusFilter: 'ALL', queue: 'unassigned' });
    }
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search), 250);
    return () => clearTimeout(timer);
  }, [search]);
  function changeView(patch: Partial<DeskView>) {
    const next = { ...view, page: 1, ...patch };
    setSelectedIds([]);
    setView(next);
    qc.setQueryData(deskKey, next);
  }
  const [activeLead, setActiveLead] = useState<Lead | null>(null);
  const [convertTarget, setConvertTarget] = useState<Lead | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [massOwnerId, setMassOwnerId] = useState('');

  const [showSla, setShowSla] = useState(false);
  const { data, isLoading, isError, error, refetch } = useLeads({
    sla: showSla,
    page, limit: 75, search: query,
    status: statusFilter === 'ALL' ? undefined : statusFilter,
    queue: queue || undefined,
    sortBy: 'createdAt',
    sortDir: 'desc',
  });
  const users = useUsers({ forLead: true });
  const updateLead = useUpdateLead();
  const updateStatus = useUpdateLeadStatus();
  const convertLead = useConvertLead();
  const { receipt, dismiss } = useLeadReceipt();

  const leadCols = useColumnVisibility('leads', [
    { key: 'name', label: 'Name' },
    { key: 'company', label: 'Company' },
    { key: 'score', label: 'Score' },
    { key: 'status', label: 'Status' },
    { key: 'source', label: 'Source' },
    { key: 'owner', label: 'Owner' },
    { key: 'created', label: 'Created' },
  ]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } })
  );

  const leads: DeskRow[] = useMemo(() => {
    const names = new Map(users.data?.data.map(user => [user.id, user.firstName + ' ' + user.lastName]));
    return (data?.data ?? []).map(lead => ({
      ...lead,
      ownerName: names.get(lead.ownerId ?? '') || (lead.ownerId === rep ? 'You' : lead.ownerId || 'Unassigned'),
    }));
  }, [data?.data, users.data, rep]);
  const sla = data?.summary?.sla;
  const measured = sla ? sla.onTime + sla.late + sla.overdue : 0;
  const counts = data?.summary?.counts ?? {};
  const stats = {
    total: data?.total ?? 0, qualified: counts.QUALIFIED ?? 0, working: counts.WORKING ?? 0,
    converted: counts.CONVERTED ?? 0, averageScore: data?.summary?.averageScore ?? '—',
  };
  const pages = Math.max(1, Math.ceil(stats.total / 75));

  const columns = useMemo(() => {
    const byStatus = new Map<LeadStatusLiteral, Lead[]>();
    for (const col of STATUS_COLUMNS) byStatus.set(col.id, []);
    for (const lead of leads) {
      byStatus.get(lead.status as LeadStatusLiteral)?.push(lead);
    }
    return byStatus;
  }, [leads]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const canUpdate = hasPermission('leads:update');
  const canConvert = hasPermission('leads:convert') || hasPermission('leads:update');

  function onDragStart(event: DragStartEvent) {
    setActiveLead(leads.find((lead) => lead.id === event.active.id) ?? null);
  }

  function onDragEnd(event: DragEndEvent) {
    setActiveLead(null);
    if (!event.over || !canUpdate) return;
    const id = String(event.active.id);
    const target = event.over.id as LeadStatusLiteral;
    const lead = leads.find((item) => item.id === id);
    if (!lead || lead.status === target) return;
    if (target === 'CONVERTED') {
      if (canConvert && (lead as DeskRow).gdprConsent && !(lead as DeskRow).doNotContact) setConvertTarget(lead);
      return;
    }
    if (lead.status === 'CONVERTED') return;
    updateStatus.mutate(
      { id, status: target },
      { onError: (err) => notify.error('Failed to move lead', err.message) }
    );
  }

  function onConfirmConvert() {
    if (!convertTarget) return;
    convertLead.mutate(
      { id: convertTarget.id },
      {
        onSuccess: () => {
          notify.success('Lead converted');
          setConvertTarget(null);
        },
        onError: (err) => notify.error('Conversion failed', err.message),
      }
    );
  }

  async function runMassOwnerChange() {
    if (!massOwnerId || selectedIds.length === 0) return;
    try {
      const result = await api.patch<{ count: number }>('/leads/mass-update', { ids: selectedIds, data: { ownerId: massOwnerId } });
      setSelectedIds([]);
      setMassOwnerId('');
      if (result.count === selectedIds.length) notify.success('Leads reassigned');
      else notify.error((result.count ?? 0) + ' reassignments confirmed. Review the remaining leads.');
      await qc.invalidateQueries({ queryKey: ['leads'] });
    } catch (err) {
      notify.error('Failed to reassign leads', err instanceof Error ? err.message : undefined);
    }
  }

  async function rateSelected(rating: string) {
    if (!canUpdate || !rating || !selectedIds.length) return;
    if (!await confirm(`Replace the rating on ${selectedIds.length} selected leads with ${rating}? All other fields stay unchanged.`, 'Update rating')) return;
    try {
      const result = await api.patch<{ count: number; skipped: { id: string }[] }>('/leads/mass-update', { ids: selectedIds, data: { rating } });
      setSelectedIds(result.skipped.map(row => row.id));
      if (result.skipped.length) notify.error(`${result.count} updated. Review the remaining selection.`);
      else notify.success(`Rated ${result.count} leads ${rating}`);
      await qc.invalidateQueries({ queryKey: ['leads'] });
    } catch (err) {
      notify.error('Rating update failed', err instanceof Error ? err.message : undefined);
    }
  }

  async function runMassDelete() {
    if (selectedIds.length === 0) return;
    if (!await confirm(`Archive ${selectedIds.length} leads? You can restore them in Recycle Bin.`, 'Archive leads')) return;
    try {
      const result = await api.delete<{ count: number; skipped: { id: string }[] }>('/leads/mass-delete', { data: { ids: selectedIds } });
      setSelectedIds(result.skipped.map(row => row.id));
      await qc.invalidateQueries({ queryKey: ['recycle-bin'] });
      if (result.count === selectedIds.length) notify.success('Leads archived');
      else notify.error((result.count ?? 0) + ' archives confirmed. Review the remaining leads.');
      await qc.invalidateQueries({ queryKey: ['leads'] });
    } catch (err) {
      notify.error('Failed to archive leads', err instanceof Error ? err.message : undefined);
    }
  }

  return (
    <div className="space-y-6">
      {receipt && <div role="status" className="flex items-center justify-between gap-3 rounded-lg bg-primary-container p-3 text-sm text-on-surface">
        {receipt}
        <button type="button" onClick={dismiss} className="font-semibold text-primary">{uiLabel("Dismiss")}</button>
      </div>}
      <CRMPageHeader
        eyebrow={uiLabel("Sales")}
        icon={Target}
        title={uiLabel("Leads")}
        description={uiLabel("Capture prospects, qualify intent, assign ownership, and convert cleanly into accounts, contacts, and deals.")}
        badges={
          <span className="rounded-lg bg-surface-container-high px-3 py-2 text-xs font-semibold text-on-surface-variant">
            {uiLabel("Codes, routing, scoring, conversion")}
          </span>
        }
        actions={hasPermission('leads:create') &&
          <Link
            href="/leads/new"
            className="inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-bold text-on-primary transition hover:opacity-90"
          >
            <UserPlus className="h-4 w-4" />
            {uiLabel("New Lead")}
          </Link>
        }
        metrics={
          isError ? <p role="status">Totals unavailable</p> : <CRMMetricGrid>
            <CRMMetricCard icon={Users} label={uiLabel("Total leads")} value={stats.total.toLocaleString()} note={`${leads.length} visible`} />
            <CRMMetricCard icon={CheckCircle2} label={uiLabel("Qualified")} value={stats.qualified.toLocaleString()} note="ready handoff" tone="emerald" />
            <CRMMetricCard icon={ListChecks} label={uiLabel("Working")} value={stats.working.toLocaleString()} note="active follow-up" tone="amber" />
            <CRMMetricCard icon={Sparkles} label={uiLabel("Avg score")} value={String(stats.averageScore)} note={`${stats.converted} converted`} />
          </CRMMetricGrid>
        }
      />

      <div className="grid gap-6 xl:grid-cols-[280px_minmax(0,1fr)]">
        <aside className="hidden xl:block">
          <SavedViewsControl
            entityType="lead"
            onApply={(filters) => {
              changeView({
                search: typeof filters.search === 'string' ? filters.search : '',
                statusFilter: STATUS_COLUMNS.find(col => col.id === filters.status)?.id ?? 'ALL',
                queue: filters.queue === 'overdue' || filters.queue === 'unassigned' ? filters.queue : '',
              });
            }}
            currentFilters={{ search, status: statusFilter, queue }}
          />
        </aside>

        <div className="min-w-0 space-y-5">
          <CRMToolbar>
            <CRMFilterPills<'ALL' | LeadStatusLiteral>
              value={statusFilter}
              options={[
                { value: 'ALL', label: 'All' },
                ...STATUS_COLUMNS.map((status) => ({ value: status.id, label: status.label })),
              ]}
              onChange={statusFilter => changeView({ statusFilter })}
            />

            <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
              <label className="relative block min-w-0 lg:w-80">
                <span className="sr-only">{uiLabel("Search leads")}</span>
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
                <input
                  type="search"
                  value={search}
                  onChange={(event) => changeView({ search: event.target.value })}
                  placeholder={uiLabel("Search name, company, email, code...")}
                  className="h-11 w-full rounded-lg border border-outline-variant bg-surface-container-low pl-10 pr-3 text-sm text-on-surface outline-none transition focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
                />
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <ColumnChooser
                  allColumns={leadCols.allColumns}
                  visibleKeys={leadCols.visibleKeys}
                  onChange={leadCols.setVisibleKeys}
                  onReset={leadCols.reset}
                />
                {hasPermission('leads:create') && hasPermission('data:import') && <ImportButton module="leads" onImported={() => void refetch()} />}
                {search === query && data && (
                  <ExportButton module="leads" visible={leads} selectedIds={selectedIds}
                    filters={{ search: query.trim(), status: statusFilter, queue }} />
                )}
              </div>
            </div>
          </CRMToolbar>

          <CRMToolbar>
            <CRMSegmentedControl<'table' | 'kanban'>
              value={viewMode}
              options={[
                { value: 'table', label: 'Table', icon: BarChart3 },
                { value: 'kanban', label: 'Kanban', icon: LayoutGrid },
              ]}
              onChange={setViewMode}
            />
            <label className="inline-flex items-center gap-2 text-sm text-on-surface-variant">
              <Filter className="h-4 w-4" /> {uiLabel("Queue")}
              <select value={queue} className="rounded-lg border border-outline-variant bg-surface px-2 py-2"
                onChange={event => changeView({ queue: event.target.value as DeskView['queue'] })}>
                <option value="">{uiLabel("All leads")}</option>
                <option value="unassigned">{uiLabel("Unassigned")}</option>
                <option value="overdue">{uiLabel("First touch overdue")}</option>
              </select>
            </label>
            <nav aria-label={uiLabel("Lead pages")} className="inline-flex items-center gap-3 text-sm">
              <button type="button" className="text-primary disabled:opacity-50" disabled={page <= 1}
                onClick={() => changeView({ page: Math.min(page - 1, pages) })}>{uiLabel("Previous")}</button>
              <span aria-live="polite">{uiLabel("Page")} {page} {uiLabel("of")} {pages}</span>
              <button type="button" className="text-primary disabled:opacity-50" disabled={page >= pages}
                onClick={() => changeView({ page: page + 1 })}>{uiLabel("Next")}</button>
            </nav>
          </CRMToolbar>

          <button type="button" aria-expanded={showSla} className="text-sm font-medium text-primary"
            onClick={() => setShowSla(value => !value)}>{showSla ? 'Hide' : 'Show'} {uiLabel("first-touch SLA")}</button>
          {showSla && sla && <section aria-label={uiLabel("First-touch SLA")} className="space-y-1 rounded-lg border border-outline-variant p-3 text-sm">
            <h3 className="font-semibold">{uiLabel("All matching leads ·")} {measured ? Math.round(100 * sla.onTime / measured) + '% on time' : 'No measured deadlines'}</h3>
            <p>{sla.onTime} {uiLabel("on time ·")} {sla.late} {uiLabel("late ·")} {sla.overdue} {uiLabel("overdue without outreach")}</p>
            <p>{sla.contacted} {uiLabel("with outreach")}{sla.responded !== null && ' · ' + sla.responded + ' with a logged connection or reply'}</p>
            <p className="text-on-surface-variant">{uiLabel("Excluded from rate ·")} {sla.pending} {uiLabel("pending ·")} {sla.noDeadline} {uiLabel("without deadline ·")} {sla.unknown} {uiLabel("unknown timing ·")} {sla.closedUntouched} {uiLabel("closed without outreach")}</p>
          </section>}
          {data?.summary && !data.summary.deadlineConfigured && (
            <p role="status" className="text-sm text-on-surface-variant">{uiLabel("First touch deadline not configured. Only existing deadlines can appear in the overdue queue.")}</p>
          )}
          {isLoading || search !== query ? (
            <CRMTableShell>
              <TableSkeleton rows={8} cols={8} />
            </CRMTableShell>
          ) : isError ? (
            <CRMErrorState
              title={uiLabel("Failed to load leads")}
              description={error instanceof Error ? error.message : 'Unknown error'}
              action={
                <button
                  type="button"
                  onClick={() => void refetch()}
                  className="inline-flex h-10 items-center rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface transition hover:bg-surface-container-low"
                >
                  {uiLabel("Try again")}
                </button>
              }
            />
          ) : leads.length === 0 ? (
            <CRMTableShell>
              <CRMEmptyState
                icon={Target}
                title={uiLabel("No leads match this view")}
                description={uiLabel("Adjust the filters, import leads, or create a new lead to start the pipeline.")}
                action={
                  <div hidden={!hasPermission('leads:create')} className="flex flex-wrap items-center justify-center gap-2">
                    <Link
                      href="/leads/new"
                      className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-bold text-on-primary transition hover:opacity-90"
                    >
                      <UserPlus className="h-4 w-4" />
                      {uiLabel("Add Lead")}
                    </Link>
                    <Link
                      href="/settings/migration"
                      className="inline-flex h-9 items-center rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface transition hover:bg-surface-container-low"
                    >
                      {uiLabel("Import CSV")}
                    </Link>
                  </div>
                }
              />
            </CRMTableShell>
          ) : viewMode === 'kanban' ? (
            <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd}>
              <div className="flex gap-4 overflow-x-auto rounded-xl border border-outline-variant bg-surface p-4 shadow-card">
                {STATUS_COLUMNS.map((column) => (
                  <KanbanColumn
                    key={column.id}
                    status={column.id}
                    label={column.label}
                    hint={column.hint}
                    leads={columns.get(column.id) ?? []}
                    total={counts[column.id] ?? 0}
                    canDrag={canUpdate}
                  />
                ))}
              </div>
              <DragOverlay>{activeLead ? <LeadCard lead={activeLead} /> : null}</DragOverlay>
            </DndContext>
          ) : (
            <LeadTable
              leads={leads}
              selectedSet={selectedSet}
              selectedIds={selectedIds}
              setSelectedIds={setSelectedIds}
              massOwnerId={massOwnerId}
              setMassOwnerId={setMassOwnerId}
              users={users.data?.data ?? []}
              onMassOwnerChange={runMassOwnerChange}
              onMassDelete={runMassDelete}
              onRate={rateSelected}
              visibleColumns={leadCols.visibleKeys}
              updateLead={(id, update) => updateLead.mutate({ id, data: update })}
              canConvert={canConvert}
              setConvertTarget={setConvertTarget}
            />
          )}
        </div>
      </div>

      {ConfirmDialog}
      {convertTarget ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-on-surface/40 p-4">
          <div className="w-full max-w-md rounded-xl bg-surface p-6 shadow-modal">
            <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-primary-container text-primary">
              <Briefcase className="h-5 w-5" />
            </div>
            <h2 className="mt-4 text-xl font-semibold text-on-surface">{uiLabel("Convert lead?")}</h2>
            <p className="mt-2 text-sm leading-6 text-on-surface-variant">
              {uiLabel("This will create linked CRM records for")} <span className="font-bold">{displayName(convertTarget)}</span> {uiLabel("and mark the lead as converted.")}
            </p>
            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                className="rounded-lg border border-outline-variant px-4 py-2 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low"
                onClick={() => setConvertTarget(null)}
                disabled={convertLead.isPending}
              >
                {uiLabel("Cancel")}
              </button>
              <button
                type="button"
                className="rounded-lg bg-primary px-4 py-2 text-sm font-bold text-on-primary transition hover:opacity-90 disabled:opacity-60"
                onClick={onConfirmConvert}
                disabled={convertLead.isPending}
              >
                {convertLead.isPending ? 'Converting...' : 'Convert'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function LeadTable({
  leads,
  selectedSet,
  selectedIds,
  setSelectedIds,
  massOwnerId,
  setMassOwnerId,
  users,
  onMassOwnerChange,
  onMassDelete,
  onRate,
  visibleColumns,
  updateLead,
  canConvert,
  setConvertTarget,
}: {
  leads: DeskRow[];
  selectedSet: Set<string>;
  selectedIds: string[];
  setSelectedIds: React.Dispatch<React.SetStateAction<string[]>>;
  massOwnerId: string;
  setMassOwnerId: (value: string) => void;
  users: Array<{ id: string; firstName: string; lastName: string }>;
  onMassOwnerChange: () => Promise<void>;
  onMassDelete: () => Promise<void>;
  onRate: (rating: string) => Promise<void>;
  visibleColumns: string[];
  updateLead: (id: string, update: UpdateLeadInput) => void;
  canConvert: boolean;
  setConvertTarget: (lead: Lead) => void;
}) {
  const uiLabel = useWorkspaceLabel();
  const { display: displayCreated } = useWorkspaceDate();
  const canRate = useAuthStore(s => s.hasPermission('leads:update'));
  const canArchive = useAuthStore(s => s.hasPermission('leads:delete'));
  return (
    <div className="space-y-3">
      {selectedIds.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-primary/20 bg-primary-container p-3 text-sm shadow-card">
          <span className="font-bold text-primary">{selectedIds.length} {uiLabel("selected")}</span>
          <EnrollInCadence objectType="LEAD" ids={selectedIds} onDone={() => setSelectedIds([])} />
          {canRate && <>
          <select aria-label={uiLabel("Update lead rating")} value="" onChange={event => void onRate(event.target.value)} className="h-9 rounded-lg bg-surface px-3 text-xs">
            <option value="">{uiLabel("Change rating…")}</option>
            {['HOT','WARM','COLD'].map(rating => <option key={rating}>{rating}</option>)}
          </select>
          <select
            className="h-9 rounded-lg border border-primary/20 bg-surface px-3 text-xs text-on-surface outline-none"
            value={massOwnerId}
            onChange={(event) => setMassOwnerId(event.target.value)}
          >
            <option value="">{uiLabel("Change owner")}</option>
            {users.map((user) => (
              <option key={user.id} value={user.id}>
                {memberLabel(user)}
              </option>
            ))}
          </select>
          <button type="button" className="rounded-lg bg-surface px-3 py-2 text-xs font-bold text-on-surface" onClick={() => void onMassOwnerChange()}>
            {uiLabel("Change Owner")}
          </button></>}
          {canArchive && <button type="button" className="rounded-lg bg-surface px-3 py-2 text-xs font-bold text-error" onClick={() => void onMassDelete()}>
            {uiLabel("Archive")}
          </button>}
          <button type="button" className="rounded-lg bg-surface px-3 py-2 text-xs font-bold text-on-surface-variant" onClick={() => setSelectedIds([])}>
            {uiLabel("Clear")}
          </button>
        </div>
      ) : null}

      <CRMTableShell>
          <div role="region" aria-label="Lead list" tabIndex={0} className="max-w-full overflow-x-auto"><table className="w-full min-w-[900px] text-left text-sm">
            <thead className="bg-surface-container-low text-xs font-bold uppercase tracking-wider text-on-surface-variant">
              <tr>
                <th className="w-12 px-2 2xl:px-5 py-3">
                  <input
                    type="checkbox"
                    checked={leads.length > 0 && selectedIds.length === leads.length}
                    onChange={(event) => setSelectedIds(event.target.checked ? leads.map((lead) => lead.id) : [])}
                    aria-label={uiLabel("Select all leads")}
                  />
                </th>
                {visibleColumns.includes('name') ? <th className="px-2 2xl:px-5 py-3">{uiLabel("Lead")}</th> : null}
                {visibleColumns.includes('company') ? <th className="px-2 2xl:px-5 py-3">{uiLabel("Company")}</th> : null}
                {visibleColumns.includes('score') ? <th className="px-2 2xl:px-5 py-3">{uiLabel("Score")}</th> : null}
                {visibleColumns.includes('status') ? <th className="px-2 2xl:px-5 py-3">{uiLabel("Status")}</th> : null}
                {visibleColumns.includes('source') ? <th className="px-2 2xl:px-5 py-3">{uiLabel("Source")}</th> : null}
                {visibleColumns.includes('owner') ? <th className="px-2 2xl:px-5 py-3">{uiLabel("Owner")}</th> : null}
                {visibleColumns.includes('created') ? <th className="px-2 2xl:px-5 py-3">{uiLabel("Created")}</th> : null}
                <th className="px-2 2xl:px-5 py-3 text-right">{uiLabel("Actions")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {leads.map((lead) => (
                <tr key={lead.id} className="transition hover:bg-surface-container-low/80">
                  <td className="px-2 2xl:px-5 py-4">
                    <input
                      type="checkbox"
                      checked={selectedSet.has(lead.id)}
                      onChange={(event) => {
                        setSelectedIds((prev) =>
                          event.target.checked ? [...prev, lead.id] : prev.filter((id) => id !== lead.id)
                        );
                      }}
                      aria-label={`Select ${displayName(lead)}`}
                    />
                  </td>
                  {visibleColumns.includes('name') ? (
                    <td className="px-2 2xl:px-5 py-4">
                      <div className="flex items-center gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary-container text-xs font-semibold text-primary">
                          {initials(lead)}
                        </div>
                        <div className="min-w-0">
                          <Link href={`/leads/${lead.id}`} className="block truncate font-bold text-on-surface hover:text-primary">
                            {displayName(lead)}
                          </Link>
                          <p className="mt-0.5 truncate text-xs text-on-surface-variant">{lead.email ?? lead.code ?? 'No email'}</p>
                        </div>
                      </div>
                    </td>
                  ) : null}
                  {visibleColumns.includes('company') ? (
                    <td className="px-2 2xl:px-5 py-4 text-on-surface-variant">
                      <EditableCell value={lead.company ?? ''} onSave={(value) => updateLead(lead.id, { company: value || undefined })}>
                        {lead.company ?? 'No company'}
                      </EditableCell>
                    </td>
                  ) : null}
                  {visibleColumns.includes('score') ? (
                    <td className="px-2 2xl:px-5 py-4">
                      <EditableCell
                        value={String(lead.score ?? 0)}
                        onSave={(value) => {
                          const next = Number(value);
                          if (!Number.isNaN(next)) updateLead(lead.id, { score: next });
                        }}
                      >
                        <span className={cn('inline-flex h-7 min-w-9 items-center justify-center rounded px-2 text-xs font-semibold', scoreColor(lead.score))}>
                          {lead.score}
                        </span>
                      </EditableCell>
                    </td>
                  ) : null}
                  {visibleColumns.includes('status') ? (
                    <td className="px-2 2xl:px-5 py-4">
                      <EditableSelectCell
                        value={lead.status}
                        options={STATUS_OPTIONS.filter(option => option.value !== 'CONVERTED')}
                        onSave={(value) => {
                          if (lead.status !== 'CONVERTED') updateLead(lead.id, { status: value as LeadStatusLiteral });
                        }}
                      >
                        <CRMStatusBadge tone={statusTone(lead.status)}>{lead.status}</CRMStatusBadge>
                      </EditableSelectCell>
                    </td>
                  ) : null}
                  {visibleColumns.includes('source') ? (
                    <td className="px-2 2xl:px-5 py-4 text-on-surface-variant">
                      <EditableCell value={lead.source ?? ''} onSave={(value) => updateLead(lead.id, { source: (value || undefined) as UpdateLeadInput['source'] })}>
                        {lead.source ?? 'OTHER'}
                      </EditableCell>
                    </td>
                  ) : null}
                  {visibleColumns.includes('owner') ? (
                    <td className="px-2 2xl:px-5 py-4 text-on-surface-variant">
                      <EditableSelectCell
                        value={lead.ownerId ?? ''}
                        options={users.map((user) => ({ label: memberLabel(user), value: user.id }))}
                        onSave={(value) => updateLead(lead.id, { ownerId: value })}
                      >
                        {lead.needsAssignment ? 'Custodian · ' : ''}{lead.ownerName}
                      </EditableSelectCell>
                      <RoutingNote lead={lead} />
                    </td>
                  ) : null}
                  {visibleColumns.includes('created') ? (
                    <td className="px-2 2xl:px-5 py-4 text-on-surface-variant">{displayCreated(lead.createdAt, false)}</td>
                  ) : null}
                  <td className="px-2 2xl:px-5 py-4 text-right">
                    <div className="inline-flex items-center gap-2">
                      {canConvert && lead.status !== 'CONVERTED' ? (
                        <button
                          type="button"
                          disabled={!lead.gdprConsent || Boolean(lead.doNotContact)}
                          title={!lead.gdprConsent || lead.doNotContact ? 'Verify consent on the lead before converting' : undefined}
                          onClick={() => setConvertTarget(lead)}
                          className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-xs font-bold text-on-surface transition hover:bg-primary-container hover:text-primary"
                        >
                          {uiLabel("Convert")}
                        </button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
      </CRMTableShell>
    </div>
  );
}
