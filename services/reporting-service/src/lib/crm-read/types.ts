import type { ExportColumn } from '../bi-export.js';
import type { ReportQuery, SqlExecutor } from './execute.js';

export interface SalesReportParams {
  tenantId: string;
  from: Date;
  to: Date;
  pipelineId: string | null;
  ownerId: string | null;
}

export interface SalesReportSection {
  key: string;
  title: string;
  columns: ExportColumn[];
  rows: Record<string, unknown>[];
}

export interface SalesReportRun {
  sections: SalesReportSection[];
  queries: Array<{ name: string; durationMs: number; rowCount: number }>;
}

export interface SalesReportDefinition {
  key: string;
  title: string;
  description: string;
  /** Section shape, without running anything — powers the catalog endpoint. */
  describe(): Array<{ key: string; title: string; columns: ExportColumn[] }>;
  build(params: SalesReportParams): ReportQuery[];
  run(exec: SqlExecutor, params: SalesReportParams): Promise<SalesReportRun>;
}

export function text(key: string, label: string): ExportColumn {
  return { key, label, type: 'text' };
}

export function num(key: string, label: string): ExportColumn {
  return { key, label, type: 'number' };
}

export function amount(key: string, label: string): ExportColumn {
  return { key, label, type: 'money' };
}
