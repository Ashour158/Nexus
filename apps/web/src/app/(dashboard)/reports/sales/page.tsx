'use client';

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

function formatCell(value: unknown, type?: string): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (type === 'money') return n.toLocaleString(undefined, { maximumFractionDigits: 3 });
  return n.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

export default function SalesReportsPage(): ReactElement {
  const viewer = useAuthStore(s => [s.tenantId, s.userId].join(':'));
  const [reportKey, setReportKey] = useState<ReportKey>('pipeline-value');
  const [days, setDays] = useState('90');

  const { data, isLoading, error } = useQuery<SalesReportResponse>({
    queryKey: ['reports', 'sales', viewer, reportKey, days],
    queryFn: async () => {
      const res = await fetch(`/api/reports/sales/${reportKey}?days=${days}`, {
        credentials: 'same-origin',
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(res.status === 403 ? 'Your role cannot read this report.' : 'Sales reports are temporarily unavailable. Try again.');
      }
      return body.data as SalesReportResponse;
    },
    retry: false,

  });

  const summary = data?.sections.find((s) => s.key === 'summary');
  const chartSection = data?.sections.find((s) => s.key !== 'summary' && s.rows.length > 0);
  const tables = data?.sections.filter((s) => s.key !== 'summary' && s.rows.length > 0) ?? [];

  const exportHref = (format: 'csv' | 'xlsx') =>
    `/api/reports/sales/${reportKey}/export?format=${format}&days=${days}`;

  return (
    <div className="space-y-6">
      <CRMPageHeader
        eyebrow="Reporting"
        title="Sales reports"
        description="CRM performance in the selected period. Currency amounts are shown separately."
        icon={BarChart3}
        actions={
          <div className="flex items-center gap-2">
            <a
              href={exportHref('csv')}
              className="inline-flex items-center gap-2 rounded-lg border border-outline-variant px-3 py-2 text-sm font-semibold text-on-surface"
            >
              <Download className="h-4 w-4" /> CSV
            </a>
            <a
              href={exportHref('xlsx')}
              className="inline-flex items-center gap-2 rounded-lg border border-outline-variant px-3 py-2 text-sm font-semibold text-on-surface"
            >
              <FileSpreadsheet className="h-4 w-4" /> Excel
            </a>
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-3">
        <CRMSegmentedControl
          options={REPORTS.map((report) => ({ value: report.key, label: report.label }))}
          value={reportKey}
          onChange={setReportKey}
        />
        <CRMSegmentedControl options={RANGES} value={days} onChange={setDays} />
      </div>

      {isLoading ? <CRMCard title="Loading">Running the report…</CRMCard> : null}

      {error ? (
        <CRMCard title="Report unavailable">
          <CRMErrorState
            title="This report could not be computed"
            description={error instanceof Error ? error.message : 'Unknown error'}
          />
        </CRMCard>
      ) : null}

      {summary && summary.rows.length > 0 ? (
        <CRMMetricGrid className="sm:grid-cols-3 xl:grid-cols-6">
          {summary.columns.map((column) => (
            <CRMMetricCard
              key={column.key}
              icon={BarChart3}
              label={column.label}
              value={formatCell(summary.rows[0][column.key], column.type)}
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
              <tr className="border-b border-outline-variant text-left text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                {section.columns.map((column) => (
                  <th key={column.key} className="px-3 py-2">
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {section.rows.map((row, index) => (
                <tr key={index} className="border-b border-outline-variant/60">
                  {section.columns.map((column) => (
                    <td key={column.key} className="px-3 py-2 text-on-surface">
                      {formatCell(row[column.key], column.type)}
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
            title="Nothing in this period"
            description="No deals or activities fall inside the selected window."
          />
        </CRMCard>
      ) : null}

      {data ? (
        <p className="text-xs text-on-surface-variant">
          Source: {data.source} · period {data.period.from.slice(0, 10)} to {data.period.to.slice(0, 10)} ·
          generated {new Date(data.generatedAt).toLocaleString()}
        </p>
      ) : null}
    </div>
  );
}
