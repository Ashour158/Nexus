'use client';
import { useAuthStore } from '@/stores/auth.store';

import { mayListFields } from '@/lib/dataset-access';
import { accessDenied } from '@/lib/access-denied';

import { useSearchParams } from 'next/navigation';
import { Suspense, type ReactElement, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  BarChart3,
  Clock,
  Download,
  Filter,
  GitMerge,
  Layers,
  Play,
  Plus,
  Save,
  Sparkles,
  Table2,
  Trash2,
} from 'lucide-react';
import { cn } from '@/lib/cn';
import { notify } from '@/lib/toast';
import { ScheduleDialog } from '@/components/bi/schedule-dialog';
import {
  AGG_FNS,
  DATASETS,
  FILTER_OPS,
  TIME_GRAINS,
  type AggFn,
  type Dataset,
  type ExportFormat,
  type FilterOp,
  type QuickCalc,
  type QueryResult,
  type ReportSpec,
  type ReportSpecFilter,
  type ReportSpecJoin,
  type ReportSpecMeasure,
  type TimeGrain,
} from '@/lib/bi-types';
import {
  downloadReportExport,
  runAdHocReport,
  useCreateReport,
  useDeleteReport,
  useFieldCatalog,
  useReports,
} from '@/hooks/use-bi';
import { DeskPriorityReport } from '@/components/accounts/DeskPriorityReport';
import { initialReportFields, STARTER_TEMPLATES, type MeasureDraft, type PreviewMode, type ReportTemplate } from './starters';
import { formatCurrency } from '@/lib/format';

const selectCls =
  'rounded-lg border border-outline-variant bg-surface px-2.5 py-1.5 text-sm outline-none focus:border-primary';
const inputCls =
  'rounded-lg border border-outline-variant bg-surface px-2.5 py-1.5 text-sm outline-none focus:border-primary';

interface JoinDraft {
  dataset: Dataset;
  on: string;
  alias: string;
}

const QUICK_CALC_OPTIONS: Array<{ value: '' | QuickCalc; label: string }> = [
  { value: '', label: 'None' },
  { value: 'percent_of_total', label: '% of Total' },
  { value: 'running_total', label: 'Running Total' },
  { value: 'growth', label: 'Period Growth %' },
  { value: 'rank', label: 'Rank' },
];

export default function ReportBuilderPage(): ReactElement {
  return <Suspense fallback={<p role="status">Loading report builder...</p>}><BuilderEntry /></Suspense>;
}

function BuilderEntry() {
  const params = useSearchParams();
  const actor = useAuthStore(s => JSON.stringify([s.tenantId, s.userId, s.roles, s.permissions]));
  const canAnalyze = useAuthStore(s => s.hasPermission('analytics:read'));
  const firstDataset = useAuthStore(s => DATASETS.find(d => mayListFields(d.value, s.roles, s.hasPermission))?.value);
  if (!canAnalyze) return <p className="p-6" role="alert">Ask your administrator for analytics access to build reports.</p>;
  const template = STARTER_TEMPLATES.find(t => t.id === params.get('template'));
  const dataset = template?.dataset ?? DATASETS.find(d => d.value === params.get('dataset'))?.value ?? firstDataset ?? 'deals';
  return <Builder key={actor + (template?.id ?? dataset)} initialDataset={dataset} template={template} />;
}

function Builder({ initialDataset, template }: { initialDataset: Dataset; template?: ReportTemplate }) {
  const canWrite = useAuthStore(s => s.hasPermission('analytics:export'));
  const defaults = template ?? initialReportFields(initialDataset);
  const [name, setName] = useState(template?.name ?? '');
  const [dataset, setDataset] = useState<Dataset>(initialDataset);
  const [nativeCurrency, setNativeCurrency] = useState('');
  const [perRecord, setPerRecord] = useState(Boolean(template));
  const [joins, setJoins] = useState<JoinDraft[]>([]);
  const [measures, setMeasures] = useState<MeasureDraft[]>(defaults.measures);
  const [dimensions, setDimensions] = useState<Array<{ field: string; timeGrain?: TimeGrain }>>(defaults.dimensions);
  const [filters, setFilters] = useState<Array<{ field: string; op: FilterOp; value: string }>>(template?.filters ?? []);
  const [sortField, setSortField] = useState(template?.dataset === 'invoices' ? 'occurred_at_month' : '');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [limit, setLimit] = useState<number>(200);
  const [previewMode, setPreviewMode] = useState<PreviewMode>(template?.preview ?? 'table');

  const [result, setResult] = useState<QueryResult | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);

  const { data: catalog, error: catalogError } = useFieldCatalog(dataset);
  const { data: reports } = useReports();
  const createReport = useCreateReport();
  const deleteReport = useDeleteReport();
  const [scheduling, setScheduling] = useState<{ id: string; name: string } | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);

  async function exportReport(id: string, reportName: string, format: ExportFormat) {
    setExporting(`${id}:${format}`);
    try {
      await downloadReportExport(id, format, reportName);
    } catch (err) {
      notify.error((err as Error).message || 'Export failed');
    } finally {
      setExporting(null);
    }
  }

  const spec: ReportSpec = useMemo(() => {
    const builtMeasures: ReportSpecMeasure[] = measures
      .filter((m) => (m.mode === 'formula' ? m.formula.trim().length > 0 : Boolean(m.field)))
      .map((m) =>
        m.mode === 'formula'
          ? {
              formula: m.formula.trim(),
              alias: m.alias.trim() || 'calc_metric',
              ...(m.quickCalc ? { quickCalc: m.quickCalc } : {}),
            }
          : {
              field: m.field,
              agg: m.agg,
              alias: m.alias.trim() || `${m.agg}_${m.field}`,
              ...(m.quickCalc ? { quickCalc: m.quickCalc } : {}),
            }
      );

    const builtJoins: ReportSpecJoin[] = joins
      .filter((j) => j.on.trim().length > 0)
      .map((j) => ({
        dataset: j.dataset,
        on: j.on.trim(),
        ...(j.alias.trim() ? { alias: j.alias.trim() } : {}),
      }));

    return {
      dataset,
      ...(perRecord ? { perRecord } : {}),
      ...(nativeCurrency ? { nativeCurrency } : {}),
      ...(builtJoins.length ? { joins: builtJoins } : {}),
      measures: builtMeasures,
      dimensions: dimensions
        .filter((d) => d.field)
        .map((d) => ({ field: d.field, ...(d.timeGrain ? { timeGrain: d.timeGrain } : {}) })),
      filters: filters
        .filter((f) => f.field && f.value !== '')
        .map<ReportSpecFilter>((f) => ({ field: f.field, op: f.op, value: f.op === 'in' ? f.value.split(',').map((v) => v.trim()) : f.value })),
      ...(sortField ? { sort: [{ field: sortField, dir: sortDir }] } : {}),
      limit: Math.min(10_000, Math.max(1, limit || 200)),
    };
  }, [dataset, perRecord, nativeCurrency, joins, measures, dimensions, filters, sortField, sortDir, limit]);

  const canRead = useAuthStore(s => s.hasPermission);
  const roles = useAuthStore(s => s.roles);
  const hasSelection = spec.measures.length > 0 || Boolean(spec.dimensions?.length);
  const canRun = [dataset, ...joins.map(j => j.dataset)].every(key => mayListFields(key, roles, canRead))
    && (!joins.length || ![dataset, ...joins.map(j => j.dataset)].includes('activities')
      || roles.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN'));

  async function run() {
    setRunning(true);
    setRunError(null);
    try {
      setResult(null);
      const report = await runAdHocReport(spec);
      if (report.analyticsAvailable === false) {
        if (!nativeCurrency && (dataset === 'orders' || dataset === 'invoices' || dataset === 'deals')) {
          throw new Error('No combined total is available. Enter one native currency (for example, AED) and run again. For combined totals, check exchange rates, access and query limits.');
        }
        throw new Error('Report unavailable. Check dataset access and query limits.');
      }
      setResult(report);
    } catch (err) {
      setRunError((err as Error).message || 'Failed to run report');
    } finally {
      setRunning(false);
    }
  }

  async function save() {
    if (!name.trim()) return;
    await createReport.mutateAsync({ name: name.trim(), spec });
    notify.success(`Saved report "${name.trim()}"`);
    setName('');
  }

  function applyTemplate(tpl: ReportTemplate) {
    setName(tpl.name);
    setNativeCurrency('');
    setDataset(tpl.dataset);
    setPerRecord(tpl.perRecord);
    setSortField(tpl.dataset === 'invoices' ? 'occurred_at_month' : '');
    setSortDir('asc');
    setLimit(200);
    setRunError(null);
    setJoins([]);
    setMeasures(tpl.measures);
    setDimensions(tpl.dimensions);
    setFilters(tpl.filters);
    setPreviewMode(tpl.preview);
    setResult(null);
    notify.success(`Loaded "${tpl.name}" — click Run to execute`);
  }

  function loadSavedReport(saved: { name: string; spec: ReportSpec }) {
    setName(`${saved.name} (Copy)`);
    setNativeCurrency(saved.spec.nativeCurrency ?? '');
    setDataset(saved.spec.dataset);
    setPerRecord(saved.spec.perRecord ?? false);
    setRunError(null);
    setJoins(
      (saved.spec.joins ?? []).map((j) => ({
        dataset: j.dataset,
        on: j.on,
        alias: j.alias ?? '',
      }))
    );
    setMeasures(
      (saved.spec.measures ?? []).map((m) => ({
        mode: m.formula ? 'formula' : 'agg',
        field: m.field ?? '',
        agg: m.agg ?? 'sum',
        formula: m.formula ?? '',
        alias: m.alias ?? '',
        quickCalc: m.quickCalc,
      }))
    );
    setDimensions(saved.spec.dimensions ?? []);
    setFilters(
      (saved.spec.filters ?? []).map((f) => ({
        field: f.field,
        op: f.op,
        value: String(f.value ?? ''),
      }))
    );
    setSortField(saved.spec.sort?.[0]?.field ?? '');
    setSortDir(saved.spec.sort?.[0]?.dir ?? 'desc');
    setLimit(saved.spec.limit ?? 200);
    setResult(null);
  }

  function exportAdHocCsv() {
    if (!result || !result.rows.length) return;
    const headers = result.columns.map((c) => c.label);
    const lines = [
      headers.map((h) => `"${h.replace(/"/g, '""')}"`).join(','),
      ...result.rows.map((row) =>
        result.columns
          .map((c) => `"${String(row[c.key] ?? '').replace(/"/g, '""')}"`)
          .join(',')
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(name.trim() || dataset).replace(/\s+/g, '_').toLowerCase()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const measureOpts = catalog?.measures ?? [];
  const dimensionOpts = catalog?.dimensions ?? [];
  const filterOpts = catalog?.filters ?? [];
  const dimIsDate = (field: string) => ['date', 'datetime'].includes(dimensionOpts.find((d) => d.key === field)?.type ?? '');

  function onDatasetChange(next: Dataset) {
    setNativeCurrency('');
    setDataset(next);
    setPerRecord(next === 'orders' || next === 'contacts');
    setJoins([]);
    const fields = initialReportFields(next);
    setMeasures(fields.measures);
    setDimensions(fields.dimensions);
    setFilters([]);
    setSortField('');
    setResult(null);
  }

  const numericCols = useMemo(
    () =>
      (result?.columns ?? []).filter(
        (c) => c.type === 'number' || c.type === 'money' || c.type === 'currency' || c.key.startsWith('sum_') || c.key.startsWith('count_')
      ),
    [result]
  );

  if (accessDenied(catalogError)) return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Report builder</h1>
      <p role="alert">This dataset needs workspace-wide read access. Choose another dataset or ask your workspace administrator.</p>
      <select aria-label="Dataset" value={dataset} onChange={event => onDatasetChange(event.target.value as Dataset)} className={selectCls}>
        {DATASETS.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
      </select>
    </div>
  );

  const labelCol = result?.columns.find((c) => !numericCols.includes(c)) ?? result?.columns[0];
  const primaryMetricCol = numericCols[0] ?? result?.columns[result.columns.length - 1];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link
            href="/analytics/dashboards"
            className="inline-flex items-center gap-1 text-sm font-semibold text-on-surface-variant hover:text-on-surface"
          >
            <ArrowLeft className="h-4 w-4" /> Dashboards
          </Link>
          <h1 className="mt-1 text-2xl font-bold text-on-surface">Custom Report Studio</h1>
          <p className="text-sm text-on-surface-variant">
            Report on any CRM or financial dataset with cross-object joins, calculated formulas, quick calcs, visual charts, CSV/Excel exports, and scheduled email digests.
          </p>
        </div>
      </div>

      {/* 1-Click Starter Templates */}
      <section className="rounded-xl border border-outline-variant bg-surface p-4 shadow-sm">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-on-surface-variant">
          <Sparkles className="h-3.5 w-3.5 text-primary" /> 1-Click Starter Reports
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {STARTER_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              onClick={() => applyTemplate(tpl)}
              className="rounded-lg border border-outline-variant bg-surface-container-low/50 p-3 text-left transition-colors hover:border-primary/50 hover:bg-primary-container/20"
            >
              <div className="text-sm font-semibold text-on-surface">{tpl.name}</div>
              <div className="mt-0.5 text-xs text-on-surface-variant">{tpl.description}</div>
            </button>
          ))}
        </div>
        <DeskPriorityReport />
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,400px)_minmax(0,1fr)]">
        {/* Builder Controls */}
        <div className="space-y-5 rounded-xl border border-outline-variant bg-surface p-5 shadow-sm">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant">
              Primary Dataset (13 Objects)
            </span>
            <select value={dataset} onChange={(e) => onDatasetChange(e.target.value as Dataset)} className={cn(selectCls, 'w-full')}>
              {DATASETS.map((d) => (
                <option key={d.value} value={d.value}>{d.label}</option>
              ))}
            </select>
          </label>
          {(dataset === 'orders' || dataset === 'contacts' || STARTER_TEMPLATES.some((tpl) => tpl.dataset === dataset)) && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={perRecord} onChange={(e) => {
                setPerRecord(e.target.checked);
                setResult(null);
              }} />
              {dataset === 'orders' ? 'One row per order, excluding cancellations' :
                dataset === 'contacts' ? 'Current contacts, excluding deleted records' :
                  STARTER_TEMPLATES.find((tpl) => tpl.dataset === dataset)?.description}
            </label>
          )}

          {(dataset === 'orders' || dataset === 'deals' || dataset === 'invoices') && (
            <label className="block text-sm">Single currency (optional)
              <input className={cn(selectCls, 'w-full')} placeholder="e.g. KWD" maxLength={3} value={nativeCurrency}
                onChange={e => {setNativeCurrency(e.target.value.trim().toUpperCase()); setResult(null);}} />
              <span className="text-xs">Leave blank for converted totals. If rates are missing, select a single currency without joins.</span>
            </label>
          )}
          {/* Cross-Object Joins */}
          <div className="space-y-2">
            <SectionHeader
              label="Cross-Object Joins"
              icon={<GitMerge className="h-3.5 w-3.5" />}
              onAdd={() => setJoins((p) => [...p, { dataset: 'accounts', on: 'account_id', alias: '' }])}
            />
            {joins.map((j, i) => (
              <div key={i} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1.5">
                <select
                  value={j.dataset}
                  onChange={(e) =>
                    setJoins((p) => p.map((r, idx) => (idx === i ? { ...r, dataset: e.target.value as Dataset } : r)))
                  }
                  className={selectCls}
                >
                  {DATASETS.map((d) => (
                    <option key={d.value} value={d.value}>{d.label}</option>
                  ))}
                </select>
                <input
                  value={j.on}
                  onChange={(e) => setJoins((p) => p.map((r, idx) => (idx === i ? { ...r, on: e.target.value } : r)))}
                  placeholder="FK field (e.g. account_id)"
                  className={inputCls}
                />
                <RemoveBtn onClick={() => setJoins((p) => p.filter((_, idx) => idx !== i))} />
              </div>
            ))}
          </div>

          {/* Measures + Calculated Formulas */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant">
                <Layers className="h-3.5 w-3.5" /> Measures &amp; Formulas
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setMeasures((p) => [
                      ...p,
                      { mode: 'agg', field: measureOpts[0]?.key ?? 'id', agg: 'sum', formula: '', alias: '' },
                    ])
                  }
                  className="inline-flex items-center gap-0.5 text-xs font-semibold text-primary hover:underline"
                >
                  <Plus className="h-3 w-3" /> Metric
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setMeasures((p) => [
                      ...p,
                      { mode: 'formula', field: '', agg: 'sum', formula: '', alias: 'ratio' },
                    ])
                  }
                  className="inline-flex items-center gap-0.5 text-xs font-semibold text-tertiary hover:underline"
                >
                  <Plus className="h-3 w-3" /> Formula
                </button>
              </div>
            </div>
            {measures.length === 0 && (
              <p className="text-[11px] text-on-surface-variant">
                Choose a measure or group by a dimension before running the report.
              </p>
            )}
            {measures.map((m, i) => (
              <div key={i} className="space-y-1.5 rounded-lg border border-outline-variant/70 bg-surface-container-low/40 p-2">
                <div className="flex items-center gap-1.5">
                  {m.mode === 'agg' ? (
                    <>
                      <select
                        value={m.agg}
                        onChange={(e) =>
                          setMeasures((p) => p.map((r, idx) => (idx === i ? { ...r, agg: e.target.value as AggFn } : r)))
                        }
                        className={selectCls}
                      >
                        {AGG_FNS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
                      </select>
                      <select
                        value={m.field}
                        onChange={(e) =>
                          setMeasures((p) => p.map((r, idx) => (idx === i ? { ...r, field: e.target.value } : r)))
                        }
                        className={cn(selectCls, 'flex-1')}
                      >
                        {measureOpts.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                      </select>
                    </>
                  ) : (
                    <input
                      value={m.formula}
                      onChange={(e) =>
                        setMeasures((p) => p.map((r, idx) => (idx === i ? { ...r, formula: e.target.value } : r)))
                      }
                      placeholder="Formula e.g. won_val / total_val"
                      className={cn(inputCls, 'flex-1 font-mono text-xs')}
                    />
                  )}
                  <RemoveBtn onClick={() => setMeasures((p) => p.filter((_, idx) => idx !== i))} />
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    value={m.alias}
                    onChange={(e) =>
                      setMeasures((p) => p.map((r, idx) => (idx === i ? { ...r, alias: e.target.value } : r)))
                    }
                    placeholder="Alias (optional)"
                    className={cn(inputCls, 'text-xs')}
                  />
                  <select
                    value={m.quickCalc ?? ''}
                    onChange={(e) =>
                      setMeasures((p) =>
                        p.map((r, idx) =>
                          idx === i
                            ? { ...r, quickCalc: (e.target.value || undefined) as QuickCalc | undefined }
                            : r
                        )
                      )
                    }
                    className={cn(selectCls, 'text-xs')}
                  >
                    {QUICK_CALC_OPTIONS.map((q) => (
                      <option key={q.value} value={q.value}>{q.label}</option>
                    ))}
                  </select>
                </div>
              </div>
            ))}
          </div>

          {/* Dimensions */}
          <div className="space-y-2">
            <SectionHeader
              label="Group By (Dimensions)"
              onAdd={() => setDimensions((p) => [...p, { field: dimensionOpts[0]?.key ?? '' }])}
            />
            {dimensions.map((d, i) => (
              <div key={i} className="flex items-center gap-2">
                <select
                  value={d.field}
                  onChange={(e) => setDimensions((p) => p.map((r, idx) => (idx === i ? { ...r, field: e.target.value } : r)))}
                  className={cn(selectCls, 'flex-1')}
                >
                  {dimensionOpts.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                </select>
                {dimIsDate(d.field) && (
                  <select
                    value={d.timeGrain ?? ''}
                    onChange={(e) =>
                      setDimensions((p) =>
                        p.map((r, idx) =>
                          idx === i ? { ...r, timeGrain: (e.target.value || undefined) as TimeGrain | undefined } : r
                        )
                      )
                    }
                    className={selectCls}
                  >
                    <option value="">(raw)</option>
                    {TIME_GRAINS.map((g) => <option key={g.value} value={g.value}>{g.label}</option>)}
                  </select>
                )}
                <RemoveBtn onClick={() => setDimensions((p) => p.filter((_, idx) => idx !== i))} />
              </div>
            ))}
          </div>

          {/* Filters */}
          <div className="space-y-2">
            <SectionHeader
              label="Filters"
              icon={<Filter className="h-3.5 w-3.5" />}
              onAdd={() => setFilters((p) => [...p, { field: filterOpts[0]?.key ?? '', op: 'eq', value: '' }])}
            />
            {filters.map((f, i) => (
              <div key={i} className="flex items-center gap-1.5">
                <select
                  value={f.field}
                  onChange={(e) => setFilters((p) => p.map((r, idx) => (idx === i ? { ...r, field: e.target.value } : r)))}
                  className={cn(selectCls, 'min-w-0 flex-1')}
                >
                  {filterOpts.map((opt) => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
                </select>
                <select
                  value={f.op}
                  onChange={(e) => setFilters((p) => p.map((r, idx) => (idx === i ? { ...r, op: e.target.value as FilterOp } : r)))}
                  className={selectCls}
                >
                  {FILTER_OPS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <input
                  value={f.value}
                  onChange={(e) => setFilters((p) => p.map((r, idx) => (idx === i ? { ...r, value: e.target.value } : r)))}
                  placeholder="Value"
                  className={cn(inputCls, 'w-24')}
                />
                <RemoveBtn onClick={() => setFilters((p) => p.filter((_, idx) => idx !== i))} />
              </div>
            ))}
          </div>

          {/* Sort & Limit */}
          <div className="grid grid-cols-3 gap-2 border-t border-outline-variant pt-3">
            <input
              value={sortField}
              onChange={(e) => setSortField(e.target.value)}
              placeholder="Sort field"
              className={cn(inputCls, 'text-xs')}
            />
            <select value={sortDir} onChange={(e) => setSortDir(e.target.value as 'asc' | 'desc')} className={cn(selectCls, 'text-xs')}>
              <option value="desc">DESC</option>
              <option value="asc">ASC</option>
            </select>
            <input
              type="number"
              min={1}
              max={10000}
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value) || 200)}
              placeholder="Limit"
              className={cn(inputCls, 'text-xs')}
            />
          </div>

          {/* Run & Save */}
          <div className="space-y-2 border-t border-outline-variant pt-4">
            <button
              type="button"
              onClick={() => void run()}
              disabled={running || !canRun || !hasSelection}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary hover:opacity-90 disabled:opacity-50"
            >
              <Play className="h-4 w-4" />
              {running ? 'Running Query…' : 'Run Report'}
            </button>
            {canRun && !hasSelection && <p role="status">Add a measure or dimension to run the report.</p>}
            {!canRun && <p role="status">Select a dataset you can read across the workspace or use Sales reports for scoped results.</p>}
            {canWrite && <div className="flex gap-2">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Save report as…"
                className={cn(inputCls, 'flex-1')}
              />
              <button
                type="button"
                onClick={() => void save()}
                disabled={!canRun || !hasSelection || !name.trim() || createReport.isPending}
                className="inline-flex items-center gap-1 rounded-lg border border-outline-variant bg-surface px-3 py-1.5 text-sm font-semibold text-on-surface hover:bg-surface-container-high disabled:opacity-40"
              >
                <Save className="h-4 w-4" /> Save
              </button>
            </div>}
          </div>
        </div>

        {/* Live Output + Visualization Switcher */}
        <div className="space-y-6">
          <div className="rounded-xl border border-outline-variant bg-surface p-5 shadow-sm">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 rounded-lg bg-surface-container-low p-1">
                {(
                  [
                    { id: 'table', label: 'Table', icon: Table2 },
                    { id: 'bar', label: 'Bar', icon: BarChart3 },
                    { id: 'hbar', label: 'Horizontal', icon: BarChart3 },
                    { id: 'funnel', label: 'Funnel', icon: Layers },
                    { id: 'kpi', label: 'KPI Cards', icon: Sparkles },
                  ] as const
                ).map((mode) => {
                  const Icon = mode.icon;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => setPreviewMode(mode.id)}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold transition-colors',
                        previewMode === mode.id
                          ? 'bg-primary text-on-primary'
                          : 'text-on-surface-variant hover:text-on-surface'
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" /> {mode.label}
                    </button>
                  );
                })}
              </div>
              {canWrite && result && result.rows.length > 0 && (
                <button
                  type="button"
                  onClick={exportAdHocCsv}
                  className="inline-flex items-center gap-1 rounded-lg border border-outline-variant px-2.5 py-1 text-xs font-semibold text-on-surface hover:bg-surface-container-high"
                >
                  <Download className="h-3.5 w-3.5" /> Export CSV ({result.rows.length} rows)
                </button>
              )}
            </div>

            {result?.baseCurrency && (
              <p className="mb-3 text-sm text-on-surface-variant">
                Amounts in {result.baseCurrency}{result.fxAsOf ? ` at rates from ${new Date(result.fxAsOf).toLocaleString()}` : ''}
              </p>
            )}
            {runError && (
              <div className="mb-4 rounded-lg border border-error/40 bg-error-container/30 p-3 text-sm text-error">
                {runError}
              </div>
            )}

            {!result ? (
              <div className="flex h-64 flex-col items-center justify-center text-center text-sm text-on-surface-variant">
                <BarChart3 className="mb-2 h-8 w-8 opacity-40" />
                <p>Select a dataset or 1-click starter template and click <strong>Run Report</strong>.</p>
              </div>
            ) : result.rows.length === 0 ? (
              <div className="flex h-48 items-center justify-center text-sm text-on-surface-variant">
                Query returned 0 rows for the selected filters.
              </div>
            ) : previewMode === 'kpi' ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {result.columns.map((col) => {
                  const nums = result.rows.map((r) => Number(r[col.key])).filter((n) => Number.isFinite(n));
                  const total = nums.reduce((a, b) => a + b, 0);
                  return (
                    <div key={col.key} className="rounded-xl border border-outline-variant bg-surface-container-low/50 p-4">
                      <div className="text-xs font-semibold uppercase text-on-surface-variant">{col.label}</div>
                      <div className="mt-1 text-2xl font-bold text-on-surface">
                        {nums.length > 0
                          ? (col.type === 'currency' || col.type === 'money') && result.baseCurrency
                            ? formatCurrency(total, result.baseCurrency)
                            : total.toLocaleString()
                          : `${result.rows.length} rows`}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : previewMode === 'hbar' || previewMode === 'funnel' ? (
              <div className="space-y-2.5">
                {(() => {
                  const metricKey = primaryMetricCol?.key ?? '';
                  const maxVal = Math.max(
                    1,
                    ...result.rows.map((r) => Math.abs(Number(r[metricKey]) || 0))
                  );
                  return result.rows.slice(0, 20).map((row, idx) => {
                    const val = Number(row[metricKey]) || 0;
                    const pct = Math.max(4, Math.round((Math.abs(val) / maxVal) * 100));
                    const lbl = labelCol ? String(row[labelCol.key] ?? `Row ${idx + 1}`) : `Row ${idx + 1}`;
                    return (
                      <div key={idx} className="space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="font-medium text-on-surface">{lbl}</span>
                          <span className="font-semibold text-on-surface-variant">
                            {(primaryMetricCol?.type === 'currency' || primaryMetricCol?.type === 'money') && result.baseCurrency ? formatCurrency(val, result.baseCurrency) : val.toLocaleString()}
                          </span>
                        </div>
                        <div className="h-3 w-full overflow-hidden rounded-full bg-surface-container-high">
                          <div
                            className={cn(
                              'h-full rounded-full transition-all',
                              previewMode === 'funnel' ? 'mx-auto bg-tertiary' : 'bg-primary'
                            )}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            ) : previewMode === 'bar' ? (
              <div className="flex h-64 items-end gap-2 overflow-x-auto pb-6 pt-4">
                {(() => {
                  const metricKey = primaryMetricCol?.key ?? '';
                  const maxVal = Math.max(
                    1,
                    ...result.rows.map((r) => Math.abs(Number(r[metricKey]) || 0))
                  );
                  return result.rows.slice(0, 24).map((row, idx) => {
                    const val = Number(row[metricKey]) || 0;
                    const pct = Math.max(6, Math.round((Math.abs(val) / maxVal) * 100));
                    const lbl = labelCol ? String(row[labelCol.key] ?? `#${idx + 1}`) : `#${idx + 1}`;
                    return (
                      <div key={idx} className="flex min-w-[44px] flex-1 flex-col items-center gap-1">
                        <span className="text-[10px] font-semibold text-on-surface-variant">
                          {val.toLocaleString()}
                        </span>
                        <div className="flex h-44 w-full items-end">
                          <div
                            className="w-full rounded-t-md bg-primary transition-all"
                            style={{ height: `${pct}%` }}
                          />
                        </div>
                        <span className="max-w-[64px] truncate text-[10px] text-on-surface-variant" title={lbl}>
                          {lbl}
                        </span>
                      </div>
                    );
                  });
                })()}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-outline-variant bg-surface-container-low text-xs uppercase text-on-surface-variant">
                    <tr>
                      {result.columns.map((c) => (
                        <th key={c.key} className="px-3 py-2 font-semibold">{c.label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline-variant/60">
                    {result.rows.map((row, rIdx) => (
                      <tr key={rIdx} className="hover:bg-surface-container-low/40">
                        {result.columns.map((c) => {
                          const raw = row[c.key];
                          const formatted =
                            (c.type === 'currency' || c.type === 'money') && result.baseCurrency && typeof raw === 'number'
                              ? formatCurrency(raw, result.baseCurrency)
                              : String(raw ?? '—');
                          return (
                            <td key={c.key} className="whitespace-nowrap px-3 py-2 text-on-surface">
                              {formatted}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Saved Reports Library */}
          <div className="rounded-xl border border-outline-variant bg-surface p-5 shadow-sm">
            <h2 className="mb-3 text-base font-semibold text-on-surface">
              Saved Reports ({reports?.length ?? 0})
            </h2>
            {!reports?.length ? (
              <p className="text-sm text-on-surface-variant">No saved reports yet.</p>
            ) : (
              <div className="divide-y divide-outline-variant">
                {reports.map((rep) => (
                  <div key={rep.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                    <div>
                      <div className="text-sm font-semibold text-on-surface">{rep.name}</div>
                      <div className="text-xs text-on-surface-variant">
                        Dataset: {rep.spec.dataset} · {rep.spec.measures?.length ?? 0} measures ·{' '}
                        {rep.spec.dimensions?.length ?? 0} dimensions
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => loadSavedReport(rep)}
                        className="rounded-md border border-outline-variant px-2 py-1 text-xs font-medium text-on-surface hover:bg-surface-container-high"
                      >
                        Load
                      </button>
                      {canWrite && <><button
                        type="button"
                        onClick={() => setScheduling({ id: rep.id, name: rep.name })}
                        className="inline-flex items-center gap-1 rounded-md border border-outline-variant px-2 py-1 text-xs font-medium text-on-surface hover:bg-surface-container-high"
                      >
                        <Clock className="h-3 w-3" /> Schedule
                      </button>
                      <button
                        type="button"
                        disabled={exporting === `${rep.id}:csv`}
                        onClick={() => void exportReport(rep.id, rep.name, 'csv')}
                        className="inline-flex items-center gap-1 rounded-md border border-outline-variant px-2 py-1 text-xs font-medium text-on-surface hover:bg-surface-container-high"
                      >
                        <Download className="h-3 w-3" /> CSV
                      </button>
                      <button
                        type="button"
                        onClick={() => deleteReport.mutate(rep.id)}
                        className="rounded-md p-1 text-error hover:bg-error-container/30"
                        aria-label={`Delete ${rep.name}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button></>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {scheduling && (
        <ScheduleDialog
          reportId={scheduling.id}
          reportName={scheduling.name}
          onClose={() => setScheduling(null)}
        />
      )}
    </div>
  );
}

function SectionHeader({
  label,
  icon,
  onAdd,
}: {
  label: string;
  icon?: ReactElement;
  onAdd: () => void;
}) {
  return (
    <div className="flex items-center justify-between">
      <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant">
        {icon}
        {label}
      </span>
      <button
        type="button"
        onClick={onAdd}
        className="inline-flex items-center gap-0.5 text-xs font-semibold text-primary hover:underline"
      >
        <Plus className="h-3 w-3" /> Add
      </button>
    </div>
  );
}

function RemoveBtn({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded p-1 text-on-surface-variant hover:bg-error-container/30 hover:text-error"
      aria-label="Remove item"
    >
      <Trash2 className="h-3.5 w-3.5" />
    </button>
  );
}
