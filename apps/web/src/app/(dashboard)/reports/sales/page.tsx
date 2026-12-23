'use client';

import { useWorkspaceLabel, NavigationLocale } from '@/components/layout/navigation-locale';
import { useContext } from 'react';

import { useState, type ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BarChart3, Download, FileSpreadsheet } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import {
  CRMCard,
  CRMEmptyState,
  CRMErrorState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMTableShell,
} from '@/components/ui/crm';
import { SalesReportChart, type ReportSection } from '@/components/reporting/sales-report-chart';

type ReportKey = 'pipeline-value' | 'win-rate' | 'velocity' | 'activity-volume' | 'forecast';

const REPORTS: Array<{ key: ReportKey; label: string }> = [
  { key: 'pipeline-value', label: 'Pipeline' },
  { key: 'win-rate', label: 'Win rate' },
  { key: 'velocity', label: 'Velocity' },
  { key: 'activity-volume', label: 'Activity' },
  { key: 'forecast', label: 'Forecast' },
];

const RANGES = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '12 months' },
];

interface SalesReportResponse {
  key: string;
  title: string;
  description: string;
  period: { from: string; to: string };
  generatedAt: string;
  source: string;
  sections: ReportSection[];
  queries: Array<{ name: string; durationMs: number; rowCount: number }>;
}

function formatCell(value: unknown, type: string | undefined, locale: string): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (type === 'money') return n.toLocaleString(locale, { maximumFractionDigits: 3 });
  return n.toLocaleString(locale, { maximumFractionDigits: 1 });
}

export default function SalesReportsPage(): ReactElement {
  const tr = useWorkspaceLabel();
  const locale = useContext(NavigationLocale);
  const token = useAuthStore(s => s.accessToken);
  const viewer = useAuthStore(s => [s.tenantId, s.userId].join(':'));
  const deals = useAuthStore(s => s.hasPermission('deals:read'));
  const activities = useAuthStore(s => s.hasPermission('activities:read'));
  const canRead = useAuthStore(s => s.hasPermission('analytics:read'));
  const canExport = useAuthStore(s => s.hasPermission('analytics:export'));
  const visible = REPORTS.filter(r => r.key === 'activity-volume' ? activities : deals);
  const [selection, setReportKey] = useState<ReportKey>('pipeline-value');
  const reportKey = visible.find(r => r.key === selection)?.key ?? visible[0]?.key ?? selection;
  const permitted = canRead && visible.length > 0;
  const [exportError, setExportError] = useState(false);
  const [days, setDays] = useState('90');

  const { data, isLoading, error } = useQuery<SalesReportResponse>({
    enabled: permitted,
    queryKey: ['reports', 'sales', viewer, reportKey, days],
    queryFn: async () => {
      const res = await fetch(`/api/reports/sales/${reportKey}?days=${days}`, {
        credentials: 'same-origin', headers: token ? { Authorization: 'Bearer ' + token } : {},
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(body?.data?.sections)) {
        throw new Error(res.status === 403 ? 'Your role cannot read this report.' : 'Sales reports are temporarily unavailable. Try again.');
      }
      return body.data as SalesReportResponse;
    },
    retry: false,

  });

  if (!permitted || error?.message === 'Your role cannot read this report.') {
    return <p role="alert">{tr('Your role cannot read this report.')}</p>;
  }
  const summary = data?.sections.find((s) => s.key === 'summary');
  const chartSection = data?.sections.find((s) => s.key !== 'summary' && s.rows.length > 0);
  const tables = data?.sections.filter((s) => s.key !== 'summary' && s.rows.length > 0) ?? [];

  const exportHref = (format: 'csv' | 'xlsx') =>
    `/api/reports/sales/${reportKey}/export?format=${format}&days=${days}`;

  async function download(format: 'csv' | 'xlsx') {
    setExportError(false);
    try {
      const res = await fetch(exportHref(format), {
        credentials: 'same-origin', headers: token ? { Authorization: 'Bearer ' + token } : {},
      });
      if (!res.ok) throw new Error('Export failed');
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = reportKey + '.' + format;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setExportError(true);
    }
  }

  return (
    <div className="space-y-6">
      <CRMPageHeader
        eyebrow={tr('Reporting')}
        title={tr('Sales reports')}
        description={tr('CRM performance in the selected period. Currency amounts are shown separately.')}
        icon={BarChart3}
        actions={canExport && data && (
          <div className="flex items-center gap-2">
            <button type="button"
              onClick={() => void download('csv')}
              className="inline-flex items-center gap-2 rounded-lg border border-outline-variant px-3 py-2 text-sm font-semibold text-on-surface"
            >
              <Download className="h-4 w-4" /> CSV
            </button>
            <button type="button"
              onClick={() => void download('xlsx')}
              className="inline-flex items-center gap-2 rounded-lg border border-outline-variant px-3 py-2 text-sm font-semibold text-on-surface"
            >
              <FileSpreadsheet className="h-4 w-4" /> Excel
            </button>
          </div>
        )}
      />
      {exportError && <p role="alert">{tr('Sales reports are temporarily unavailable. Try again.')}</p>}

      <div className="flex flex-wrap items-center gap-3">
        <CRMSegmentedControl
          options={visible.map((report) => ({ value: report.key, label: tr(report.label) }))}
          value={reportKey}
          onChange={setReportKey}
        />
        <CRMSegmentedControl options={RANGES.map(range => ({...range, label:tr(range.label)}))} value={days} onChange={setDays} />
      </div>

      {isLoading ? <CRMCard title={tr('Loading')}>{tr('Running the report…')}</CRMCard> : null}

      {error ? (
        <CRMCard title={tr('Report unavailable')}>
          <CRMErrorState
            title={tr('This report could not be computed')}
            description={tr(error.message === 'Your role cannot read this report.' ? error.message : 'Sales reports are temporarily unavailable. Try again.')}
          />
        </CRMCard>
      ) : null}

      {summary && summary.rows.length > 0 ? (
        <CRMMetricGrid className="sm:grid-cols-3 xl:grid-cols-6">
          {summary.columns.map((column) => (
            <CRMMetricCard
              key={column.key}
              icon={BarChart3}
              label={tr(column.label)}
              value={formatCell(summary.rows[0][column.key], column.type, locale)}
            />
          ))}
        </CRMMetricGrid>
      ) : null}

      {chartSection ? (
        <CRMCard title={chartSection.title} description={data?.description}>
          <SalesReportChart section={chartSection} />
        </CRMCard>
      ) : null}

      {tables.map((section) => (
        <CRMTableShell key={section.key}>
          <table className="min-w-full text-sm">
            <thead>
              <tr className="border-b border-outline-variant text-start text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                {section.columns.map((column) => (
                  <th key={column.key} className="px-3 py-2">
                    {tr(column.label)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {section.rows.map((row, index) => (
                <tr key={index} className="border-b border-outline-variant/60">
                  {section.columns.map((column) => (
                    <td key={column.key} className="px-3 py-2 text-on-surface">
                      {formatCell(row[column.key], column.type, locale)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </CRMTableShell>
      ))}

      {!isLoading && !error && tables.length === 0 && !summary ? (
        <CRMCard title={data?.title ?? 'Sales report'}>
          <CRMEmptyState
            title={tr('Nothing in this period')}
            description={tr('No deals or activities fall inside the selected window.')}
          />
        </CRMCard>
      ) : null}

      {data ? (
        <p className="text-xs text-on-surface-variant">
          {locale === 'ar' ? 'المصدر' : 'Source'}: {tr(data.source)} · {locale === 'ar' ? 'الفترة من' : 'period'} {data.period.from.slice(0, 10)} {locale === 'ar' ? 'إلى' : 'to'} {data.period.to.slice(0, 10)} ·
          {locale === 'ar' ? 'تاريخ الإنشاء' : 'generated'} {new Date(data.generatedAt).toLocaleString(locale)}
        </p>
      ) : null}
    </div>
  );
}
