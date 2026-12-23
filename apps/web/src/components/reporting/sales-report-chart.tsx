'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';

import type { ReactElement } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

export interface ReportColumn {
  key: string;
  label: string;
  type?: string;
}

export interface ReportSection {
  key: string;
  title: string;
  columns: ReportColumn[];
  rows: Array<Record<string, unknown>>;
}

function isNumeric(column: ReportColumn): boolean {
  return column.type === 'money' || column.type === 'number';
}

function formatValue(value: unknown, column: ReportColumn): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? '');
  if (column.type === 'money') {
    return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  }
  return n.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

/**
 * A single bar chart for one report section: the first text column is the axis,
 * the first money column is the measure. Sections that carry no money column
 * fall back to the first numeric column, so a counts-only section still charts.
 */
export function SalesReportChart({
  section,
  maxRows = 10,
}: {
  section: ReportSection;
  maxRows?: number;
}): ReactElement {
  const tr = useWorkspaceLabel();
  const labelColumn = section.columns.find((c) => !isNumeric(c)) ?? section.columns[0];
  const valueColumn =
    section.columns.find((c) => c.type === 'money') ??
    section.columns.find((c) => isNumeric(c));

  if (!labelColumn || !valueColumn) {
    return <p className="text-sm text-on-surface-variant">{tr('This section has nothing to chart.')}</p>;
  }

  const data = section.rows.slice(0, maxRows).map((row) => ({
    label: String(row[labelColumn.key] ?? ''),
    value: Number(row[valueColumn.key] ?? 0),
  }));

  if (data.length === 0) {
    return <p className="text-sm text-on-surface-variant">{tr('No rows for this period.')}</p>;
  }

  return (
    <div className="h-72 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 8, bottom: 8, left: 8 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
          <XAxis dataKey="label" tick={{ fontSize: 11 }} interval={0} angle={-15} textAnchor="end" height={56} />
          <YAxis tick={{ fontSize: 11 }} tickFormatter={(v: number) => formatValue(v, valueColumn)} />
          <Tooltip formatter={(v: number) => formatValue(v, valueColumn)} />
          <Bar dataKey="value" name={tr(valueColumn.label)} fill="#2563eb" radius={[4, 4, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
