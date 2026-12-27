'use client';
import { memberLabel } from '@/lib/member-label';
import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { useDealTerms } from '@/hooks/use-terms';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';

import {
  ArrowUpDown, Briefcase, Columns3, Ellipsis, LayoutGrid, List, ListFilter, Plus, RefreshCw, Search,
} from 'lucide-react';
import { DealPreview } from '@/components/deals/deal-preview';
import { DealRegister } from '@/components/deals/deal-register';
import { salesDay, closePeriods, stageInfo } from '@/components/dashboard/sales-model';
import { matchesCloseDate, sortDeals, statusOptions, userName, type RegisterSort, type StatusFilter } from '@/components/deals/register-data';
import { TableSkeleton } from '@/components/ui/skeleton';
import { PipelineBoard } from '@/components/deals/pipeline-board';
import { KanbanBoard } from '@/components/deals/KanbanBoard';
import { ExportButton } from '@/components/export/ExportButton';
import { ImportButton } from '@/components/export/ImportButton';
import { SavedViewsControl } from '@/components/crm/SavedViewsControl';
import { usePipelines, useStages } from '@/hooks/use-pipelines';
import { useLossReason } from '@/components/deals/loss-reason';
import { useDeals, usePipelineDeals, useMoveDeal } from '@/hooks/use-deals';
import { useUsers } from '@/hooks/use-users';
import { usePipelineStore } from '@/stores/pipeline.store';
import { useAuthStore } from '@/stores/auth.store';
import { ColumnChooser, useColumnVisibility } from '@/components/ui/column-chooser';
import { CRMEmptyState, CRMErrorState, CRMSegmentedControl } from '@/components/ui/crm';
import '@/styles/register.css';

const columns = [
  { key: 'account', label: 'Company' },
  { key: 'stage', label: 'Stage' },
  { key: 'amount', label: 'Value' },
  { key: 'expectedCloseDate', label: 'Close date' },
  { key: 'nextStep', label: 'Next step' },
  { key: 'owner', label: 'Owner' },
  { key: 'status', label: 'Status in all deals' },
];
const pageSize = 25;
type View = 'list' | 'pipeline' | 'board';

function readStatus(value: unknown): StatusFilter {
  return typeof value === 'string' && Object.hasOwn(statusOptions, value) ? value as StatusFilter : '';
}

const text = (value: unknown) => typeof value === 'string' ? value : '';

export function SellerWorkspace({ params }: { params: URLSearchParams }) {
  const uiLabel = useWorkspaceLabel();
  const [view, setView] = useState<View>(params.get('view') === 'board' ? 'board' : params.get('view') === 'pipeline' ? 'pipeline' : 'list');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [tools, setTools] = useState(false);
  const [compact, setCompact] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [sortBy, setSortBy] = useState<RegisterSort>('updatedAt');
  const [ascending, setAscending] = useState(false);
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState(() => ({
    search: params.get('search') ?? '',
    ownerId: params.get('ownerId') ?? '',
    stageId: params.get('stageId') ?? '',
    status: readStatus(params.get('status') ?? 'OPEN'),
    currency: params.get('currency') ?? '',
    closeFrom: params.get('closeFrom') ?? '',
    closeTo: params.get('closeTo') ?? '',
    closeMissing: params.get('closeMissing') === '1',
    renewalsOnly: false,
    expiringSoon: false,
  }));

  const { search, ownerId, stageId, status, currency, closeFrom, closeTo, closeMissing, renewalsOnly, expiringSoon } = filters;
  const scoped = Boolean(currency || closeFrom || closeTo || closeMissing);
  const userId = useAuthStore(s => s.userId);
  const {plural,singular}=useDealTerms();
  const many = plural.toLowerCase();
  const canExport = useAuthStore(s => s.hasPermission('data:export'));
  const canCreate=useAuthStore(s=>s.hasPermission('deals:create'));
  const canMove = useAuthStore(s => s.hasPermission('deals:update')) || process.env.NODE_ENV === 'development';
  const dealCols = useColumnVisibility('deals', columns);
  const pipelinesQuery = usePipelines();
  const pipelines = pipelinesQuery.data ?? [];
  const activePipeline = usePipelineStore(s => s.activePipelineId);
  const setActivePipeline = usePipelineStore(s => s.setActivePipeline);
  const [requestedPipeline, setRequestedPipeline] = useState(params.get('pipelineId'));
  const pipelineId = pipelines.find(p => p.id === requestedPipeline)?.id
    ?? pipelines.find(p => p.id === activePipeline)?.id ?? pipelines[0]?.id;
  const listPipeline = pipelines.find(p => p.id === requestedPipeline)?.id;
  const stagesQuery = useStages(pipelineId);
  const stages = stagesQuery.data ?? [];
  const owners = useUsers({ forDeal: true, limit: 100 }).data?.data ?? [];
  const contractEndBefore = useMemo(() => expiringSoon ? new Date(Date.now() + 90 * 86_400_000).toISOString() : undefined, [expiringSoon]);
  const move = useMoveDeal();
  const lossPrompt = useLossReason();

  useEffect(() => {
    if (pipelineId && pipelineId !== activePipeline) setActivePipeline(pipelineId);
  }, [pipelineId, activePipeline, setActivePipeline]);

  // Currency and close dates aren't server filters. For dashboard drills use
  // the same complete sales snapshot, then filter and page that snapshot locally.
  const query = useDeals(scoped ? { salesSnapshot: true, limit: 100 } : {
    pipelineId: view === 'list' ? listPipeline : pipelineId, stageId: stageId || undefined, ownerId: ownerId || undefined, status: status || undefined,
    search: search || undefined, isRenewal: renewalsOnly || undefined, contractEndBefore,
    page, limit: pageSize, sortBy, sortDir: ascending ? 'asc' : 'desc',
  });
  const board = usePipelineDeals(view === 'list' ? '' : pipelineId ?? '');
  const [instant, setInstant] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setInstant(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const today = salesDay(instant, query.data?.calendar?.timeZone);
  const source = query.data?.data ?? [];
  const stageLabels = scoped ? stageInfo(source, pipelines) : null;
  const owner = owners.find(o => o.id === ownerId);
  const matches = scoped ? sortDeals(source.filter(d =>
    (!status || d.status === status) && (!ownerId || ownerId === d.ownerId) &&
    (!stageId || stageId === d.stageId) && (!currency || currency === d.currency) &&
    (!renewalsOnly || d.isRenewal) && (!contractEndBefore || (d.contractEndDate && d.contractEndDate <= contractEndBefore)) &&
    matchesCloseDate(d, closeFrom, closeTo, closeMissing) && d.name.toLowerCase().includes(search.trim().toLowerCase())
  ), sortBy, ascending) : source;
  const total = scoped ? matches.length : query.data?.total ?? matches.length;
  const pageDeals = scoped ? matches.slice((page - 1) * pageSize, page * pageSize) : matches;
  const loading = query.isLoading || query.isPlaceholderData || (!scoped && pipelinesQuery.isLoading);
  const boardLoading = pipelinesQuery.isLoading || stagesQuery.isLoading || board.isLoading;
  const filtered = Boolean(stageId || ownerId || renewalsOnly || expiringSoon || scoped);

  useEffect(() => {
    if (!loading && !query.isError && page > 1 && (page - 1) * pageSize >= total) {
      setPage(Math.max(1, Math.ceil(total / pageSize)));
    }
  }, [loading, page, total, query.isError]);

  const modify = (patch: Partial<typeof filters>) => {
    setPage(1);
    setFilters(prev => ({ ...prev, ...patch }));
  };
  const reset = (patch: Partial<typeof filters> = {}) => {
    modify({
      ownerId: '', search: '', stageId: '', renewalsOnly: false, expiringSoon: false,
      currency: '', closeMissing: false, closeTo: '', closeFrom: '', status: 'OPEN', ...patch,
    });
  };
  const sort = (key: RegisterSort) => {
    setPage(1);
    setAscending(key === sortBy ? !ascending : key === 'expectedCloseDate');
    setSortBy(key);
  };
  const viewPreset = scoped ? 'scope' : ownerId && ownerId === userId && status === 'OPEN' ? 'mine' : status;
  const preset = (value: string) => {
    if (value === 'mine') reset({ ownerId: userId ?? '' });
    else if (value === 'week' || value === 'overdue') {
      const period = closePeriods(today).find(p => p.id === value);
      reset({ closeFrom: period?.from ?? '', closeTo: period?.to ?? '' });
    } else reset({ status: readStatus(value) });
  };
  const refetch = () => {
    void query.refetch();
    if (view !== 'list' && pipelineId) void board.refetch();
  };

  return (
    <section className="sales-register">
      <div className="reg-cap">
        <h1>{uiLabel(plural)}</h1>
        {view === 'list' ? (
          <select className="reg-preset" aria-label={uiLabel("Deal view")} value={viewPreset} onChange={e => preset(e.target.value)}>
            {scoped && <option value="scope">{uiLabel('Filtered ' + many)}</option>}
            <option value="OPEN">{view === 'list' && listPipeline ? uiLabel('Open ' + many) + ' · ' + pipelines.find(p => p.id === listPipeline)?.name : uiLabel('All open ' + many)}</option>
            <option value="">{uiLabel('All ' + many)}</option>
            {userId && <option value="mine">{uiLabel('My ' + many)}</option>}
            <option value="week">{uiLabel("Closing this week")}</option>
            <option value="overdue">{uiLabel("Overdue")}</option>
            <option value="WON">{uiLabel("Closed won")}</option>
            <option value="LOST">{uiLabel("Closed lost")}</option>
            <option value="DORMANT">{uiLabel("Dormant")}</option>
          </select>
        ) : <button type="button" className="reg-tool" onClick={() => setView('list')}><List size={16} /> {uiLabel("List")}</button>}
        <label className="reg-search">
          <Search size={16} />
          <input type="search" value={search} onChange={e => modify({ search: e.target.value })}
            aria-label={uiLabel(view === 'list' ? 'Find a ' + singular : 'Find loaded ' + many)}
            placeholder={uiLabel(view === 'list' ? 'Find a ' + singular : 'Find loaded ' + many)} />
        </label>
        <button type="button" className="reg-tool reg-filter" aria-label={'Filter ' + many} aria-expanded={filterOpen}
          aria-controls="register-filters" data-active={filtered || filterOpen} onClick={() => setFilterOpen(!filterOpen)}>
          <ListFilter size={16} /><span>{uiLabel("Filter")}</span>
        </button>
        {view === 'list' && source.some(d => d.amount != null) && (
            <button type="button" className="reg-tool reg-sort"
            aria-label={sortBy === 'amount' && !ascending ? 'Restore recent order' : 'Sort by highest value'}
            onClick={() => sort(sortBy === 'amount' && !ascending ? 'updatedAt' : 'amount')}>
            <ArrowUpDown size={16} /><span>{sortBy === 'amount' && !ascending ? 'Recent first' : 'Highest value'}</span>
          </button>
        )}
        <button type="button" className="reg-tool reg-options" title={uiLabel("Views, columns, import and export")} aria-expanded={tools}
          aria-label={uiLabel("More deal tools")} aria-controls="register-tools" onClick={() => setTools(!tools)}><Ellipsis size={18} /></button>
        {canCreate&&<Link href="/deals/new" className="reg-primary reg-create" aria-label={uiLabel('New ' + singular)}><Plus size={16} /> <span>{uiLabel('New ' + singular)}</span></Link>}
      </div>
      <div id="register-tools" className="reg-tools" hidden={!tools}>
        <CRMSegmentedControl<View> value={view}
          options={[{ value: 'list', label: 'List', icon: List }, { value: 'pipeline', label: 'Pipeline', icon: LayoutGrid }, { value: 'board', label: 'Board', icon: Columns3 }]}
          onChange={next => {
            if (view !== next) {
              const url = new URL(window.location.href);
                url.searchParams.set('view', next);
                if (next !== 'list' && pipelineId) url.searchParams.set('pipelineId', pipelineId);
                else if (!listPipeline) url.searchParams.delete('pipelineId');
                window.history.replaceState(window.history.state, '', url);
                setView(next);
              modify({ status: next === 'list' ? 'OPEN' : '', currency: '', closeFrom: '', closeTo: '', closeMissing: false });
              setTools(next !== 'list');
            }
          }}
        />
        {pipelines.length > 1 && (
          <select aria-label={uiLabel("Select pipeline")} value={scoped ? '' : (view === 'list' ? listPipeline : pipelineId) ?? ''}
            onChange={e => { reset();
              const selected = e.target.value;
              setRequestedPipeline(selected || null);
              if (selected) setActivePipeline(selected);
              const url = new URL(window.location.href);
              if (selected) url.searchParams.set('pipelineId', selected);
              else url.searchParams.delete('pipelineId');
              url.searchParams.delete('stageId');
              url.searchParams.set('view', view);
              window.history.replaceState(window.history.state, '', url);
             }}>
            {(scoped || view === 'list') && <option value="">{uiLabel("All pipelines")}</option>}
            {pipelines.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        {view === 'list' && <ColumnChooser allColumns={dealCols.allColumns} visibleKeys={dealCols.visibleKeys}
          onChange={dealCols.setVisibleKeys} onReset={dealCols.reset} />}
        <ImportButton module="deals" onImported={refetch} />
        {canExport && <ExportButton module="deals" visible={pageDeals} />}
        <SavedViewsControl entityType="deal" currentFilters={filters}
          onApply={f => {
            setView('list');
            reset({
              search: text(f.search), stageId: text(f.stageId), ownerId: text(f.ownerId), status: readStatus(f.status),
              currency: text(f.currency), closeFrom: text(f.closeFrom), closeTo: text(f.closeTo), closeMissing: f.closeMissing === true,
              renewalsOnly: f.renewalsOnly === true, expiringSoon: f.expiringSoon === true,
            });
          }} />
        <button type="button" className="reg-tool" onClick={refetch} title={'Refresh ' + many} aria-label={'Refresh ' + many}><RefreshCw size={16} /></button>
      </div>
      {scoped && (
        <div className="reg-scope">
          <span>{[status && statusOptions[status], currency, ownerId && (owner ? userName(owner) : 'Selected owner'),
            stageId && (stageLabels?.get(stageId)?.name || stages.find(s => s.id === stageId)?.name || 'Selected stage'),
            closeMissing ? 'No close date' : [closeFrom && 'From ' + closeFrom, closeTo && 'Through ' + closeTo].filter(Boolean).join(' '),
            'Across pipelines'].filter(Boolean).join(' · ')}</span>
          <button type="button" className="reg-tool" onClick={() => reset()}>{uiLabel("Clear filters")}</button>
        </div>
      )}
      <div className="reg-filters" id="register-filters" hidden={!filterOpen}>
        <select value={ownerId} aria-label={uiLabel("Filter by owner")} onChange={e => modify({ ownerId: e.target.value })}>
          <option value="">{uiLabel("All owners")}</option>
          {ownerId && !owners.some(u => u.id === ownerId) && <option value={ownerId}>{ownerId === userId ? 'Me' : 'Selected owner'}</option>}
          {owners.map(u => <option key={u.id} value={u.id}>{memberLabel(u)}</option>)}
        </select>
        <select value={stageId} aria-label={uiLabel("Filter by stage")} onChange={e => modify({ stageId: e.target.value })}>
          <option value="">{uiLabel("All stages")}</option>
          {stageId && !stages.some(s => s.id === stageId) && <option value={stageId}>{uiLabel("Selected stage")}</option>}
          {stages.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <label><input type="checkbox" checked={renewalsOnly} onChange={e => modify({ renewalsOnly: e.target.checked })} /> {uiLabel("Renewals")}</label>
        <label><input type="checkbox" checked={expiringSoon} onChange={e => modify({ expiringSoon: e.target.checked })} /> {uiLabel("Expiring in 90 days")}</label>
        <button type="button" className="reg-tool" onClick={() => reset()}>{uiLabel("Clear filters")}</button>
      </div>
      {view === 'list' ? (
        loading ? <TableSkeleton rows={8} cols={6} /> : query.isError ? (
          <CRMErrorState title={uiLabel("Deals unavailable")} description={uiLabel("Try reloading the register.")} action={<button className="reg-tool" onClick={refetch}>{uiLabel("Retry")}</button>} />
        ) : pageDeals.length ? (
          <DealRegister today={today} key={JSON.stringify([filters, page, sortBy, ascending, pipelineId])} deals={pageDeals} allMatches={scoped ? matches : undefined} owners={owners}
            visible={dealCols.visibleKeys} editable={canMove} sortBy={sortBy} ascending={ascending} sort={sort} showStatus={status !== 'OPEN'}
            page={page} setPage={setPage} total={total} pageSize={pageSize} compact={compact} setCompact={setCompact} />
        ) : (
          <CRMEmptyState icon={Briefcase} title={'No '+plural.toLowerCase()+' found'} description={canCreate?'Try another view or create a '+singular+'.':'Try another view or ask your manager about record access.'}
            action={<button className="reg-tool" onClick={() => reset({ status: '' })}>{uiLabel('Show all ' + many)}</button>} />
        )
      ) : (
        <div className="reg-board">
          {boardLoading ? <TableSkeleton rows={6} cols={5} />
            : pipelinesQuery.isError || stagesQuery.isError || board.isError ? <CRMErrorState title={uiLabel("Couldn’t load the board")} description={uiLabel("Check your connection and try again.")} />
            : !pipelineId || !stages.length ? <CRMEmptyState icon={Columns3} title={uiLabel("No stages configured")} description={uiLabel("Configure a pipeline and stages in Settings.")} />
            : view === 'board' ? (
              <KanbanBoard stages={stages} owners={owners} canMove={canMove}
                deals={(board.data?.data ?? []).filter(d =>
                  (!ownerId || d.ownerId === ownerId) && (!stageId || d.stageId === stageId) &&
                  (!renewalsOnly || d.isRenewal) && (!contractEndBefore || (d.contractEndDate && d.contractEndDate <= contractEndBefore)) &&
                  d.name.toLowerCase().includes(search.trim().toLowerCase()))}
                onMove={(id, stageId) => {
                  const target = stages.find(stage => stage.id === stageId);
                  if (target) lossPrompt.request(target, 1, loss => move.mutate({ id, stageId, loss }), board.data?.data.find(row => row.id === id)?.status, id);
                }} />
            ) : (
              <PipelineBoard pipelineId={pipelineId} stages={stages} search={search} stageId={stageId} ownerId={ownerId}
                renewalsOnly={renewalsOnly} contractEndBefore={contractEndBefore} onDealClick={d => setPreviewId(d.id)} />
            )}
        </div>
      )}
      {lossPrompt.dialog}
      <DealPreview deal={board.data?.data.find(d => d.id === previewId)} stages={stages} owners={owners} onClose={() => setPreviewId(null)} />
    </section>
  );
}
