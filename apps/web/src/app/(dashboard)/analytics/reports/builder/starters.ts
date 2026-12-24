import { DATASET_KEY } from '../../../../../lib/bi-types';
import type { AggFn, Dataset, FilterOp, QuickCalc, TimeGrain } from '@/lib/bi-types';

export type PreviewMode = 'table' | 'bar' | 'hbar' | 'kpi' | 'funnel';

export interface MeasureDraft {
  mode: 'agg' | 'formula';
  field: string;
  agg: AggFn;
  formula: string;
  alias: string;
  quickCalc?: QuickCalc;
}

export interface ReportTemplate {
  id: string;
  name: string;
  description: string;
  dataset: Dataset;
  perRecord: true;
  preview: PreviewMode;
  measures: MeasureDraft[];
  dimensions: Array<{ field: string; timeGrain?: TimeGrain }>;
  filters: Array<{ field: string; op: FilterOp; value: string }>;
}

export const STARTER_TEMPLATES: ReportTemplate[] = [
  {
    id: 'pipeline-by-stage',
    name: 'Pipeline by Stage',
    description: 'Open deals grouped by their latest pipeline stage',
    dataset: 'deals',
    perRecord: true,
    preview: 'funnel',
    measures: [
      { mode: 'agg', field: 'amount', agg: 'sum', formula: '', alias: 'pipeline_value' },
      { mode: 'agg', field: 'deal_id', agg: 'count', formula: '', alias: 'deal_count' },
    ],
    dimensions: [{ field: 'stage_id' }],
    filters: [],
  },
  {
    id: 'monthly-revenue',
    name: 'Monthly Invoices Issued',
    description: 'Gross invoiced amount including tax by month, excluding collections and later credits',
    dataset: 'invoices',
    perRecord: true,
    preview: 'bar',
    measures: [
      { mode: 'agg', field: 'total', agg: 'sum', formula: '', alias: 'invoiced_total' },
      { mode: 'agg', field: 'invoice_id', agg: 'count', formula: '', alias: 'invoice_count' },
    ],
    dimensions: [{ field: 'occurred_at', timeGrain: 'month' }],
    filters: [],
  },
  {
    id: 'quote-conversion',
    name: 'Quotes by Latest Event',
    description: 'Original quote value grouped by the latest recorded event',
    dataset: 'quotes',
    perRecord: true,
    preview: 'hbar',
    measures: [
      { mode: 'agg', field: 'total', agg: 'sum', formula: '', alias: 'quote_value' },
      { mode: 'agg', field: 'quote_id', agg: 'count', formula: '', alias: 'quote_count' },
    ],
    dimensions: [{ field: 'event_type' }],
    filters: [],
  },
  {
    id: 'lead-sources',
    name: 'Lead Source Breakdown',
    description: 'One lead per acquisition, grouped by original source',
    dataset: 'leads',
    perRecord: true,
    preview: 'hbar',
    measures: [{ mode: 'agg', field: 'lead_id', agg: 'count', formula: '', alias: 'lead_count' }],
    dimensions: [{ field: 'source' }],
    filters: [],
  },
  {
    id: 'ticket-sla',
    name: 'Support Tickets by Priority',
    description: 'One ticket per latest known priority',
    dataset: 'tickets',
    perRecord: true,
    preview: 'bar',
    measures: [{ mode: 'agg', field: 'ticket_id', agg: 'count', formula: '', alias: 'ticket_count' }],
    dimensions: [{ field: 'priority' }],
    filters: [],
  },
  {
    id: 'commission-summary',
    name: 'Commission Amounts by Latest Event',
    description: 'Calculated amounts grouped by latest event, excluding payout reconciliation',
    dataset: 'commissions',
    perRecord: true,
    preview: 'table',
    measures: [
      { mode: 'agg', field: 'amount', agg: 'sum', formula: '', alias: 'commission_total' },
      { mode: 'agg', field: 'commission_id', agg: 'count', formula: '', alias: 'commission_count' },
    ],
    dimensions: [{ field: 'event_type' }],
    filters: [],
  },
];

// Event datasets can contain creation and completion for the same record.
// Distinct IDs keep the initial report useful without requiring perRecord,
// which the compiler only supports on the six curated templates.
export function initialReportFields(dataset: Dataset): Pick<ReportTemplate, 'measures' | 'dimensions'> {
  return {
    measures: [{ mode: 'agg', field: DATASET_KEY[dataset], agg: 'count_distinct', formula: '',
      alias: dataset === 'activities' ? 'activity_count' : 'record_count' }],
    dimensions: dataset === 'activities' ? [{ field: 'activity_type' }] : [],
  };
}
