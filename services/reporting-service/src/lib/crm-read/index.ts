import type { SalesReportDefinition } from './types.js';
import { pipelineValueReport } from './reports/pipeline-value.js';
import { winRateReport } from './reports/win-rate.js';
import { velocityReport } from './reports/velocity.js';
import { activityVolumeReport } from './reports/activity-volume.js';
import { forecastReport } from './reports/forecast.js';

/**
 * The reports a sales team opens. Keys are stable: they appear in URLs, in
 * exports, and in audit rows.
 */
export const SALES_REPORTS: readonly SalesReportDefinition[] = [
  pipelineValueReport,
  winRateReport,
  velocityReport,
  activityVolumeReport,
  forecastReport,
];

export const SALES_REPORT_KEYS = SALES_REPORTS.map((r) => r.key);

export function getSalesReport(key: string): SalesReportDefinition | null {
  return SALES_REPORTS.find((r) => r.key === key) ?? null;
}

export type { SalesReportDefinition, SalesReportParams, SalesReportRun, SalesReportSection } from './types.js';
export { isCrmReadConfigured, getCrmReadPool, closeCrmReadPool } from './pool.js';
export { executorFor } from './execute.js';
export { ReportQueryError } from './execute.js';
