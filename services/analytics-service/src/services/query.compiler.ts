import { dealRecords } from './deal-state.js';

/**
 * Flexible query execution engine — safe ReportSpec → ClickHouse SQL compiler.
 *
 * Powers self-serve BI: a whitelisted ReportSpec (produced by reporting-service)
 * is compiled to a fully parameterized ClickHouse query and executed against the
 * existing event read-model. NO user-supplied identifier ever reaches the SQL
 * string: every field is resolved through a per-dataset WHITELIST, and every
 * value is bound via ClickHouse query_params. Anything off the whitelist is
 * rejected (SpecError → 422).
 *
 * Monetary catalog entries carry an internal marker for run-time FX conversion
 * to stay consistent with the existing roll-ups in revenue/pipeline analytics.
 */

// ── Contract (accepted EXACTLY; mirrors reporting-service) ──────────────────

export type Dataset =
  | 'deals'
  | 'leads'
  | 'activities'
  | 'revenue'
  | 'quotes'
  | 'contacts'
  | 'accounts'
  | 'orders'
  | 'invoices'
  | 'tickets'
  | 'campaigns'
  | 'subscriptions'
  | 'commissions';
export type Agg = 'sum' | 'count' | 'count_distinct' | 'avg' | 'min' | 'max';
export type TimeGrain = 'day' | 'week' | 'month' | 'quarter' | 'year';
export type FilterOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains';

export interface Measure {
  field: string;
  agg: Agg;
  alias?: string;
  /** Calculated measure: arithmetic over earlier measure aliases (no field/agg). */
  formula?: string;
}
export interface Dimension {
  field: string;
  timeGrain?: TimeGrain;
}
export interface Filter {
  field: string;
  op: FilterOp;
  value: unknown;
}
export interface Sort {
  field: string;
  dir: 'asc' | 'desc';
}
/**
 * Cross-object join. Attaches another dataset's LATEST attributes to the base
 * rows, so a report can span objects (e.g. deals joined to accounts to group by
 * `accounts.industry`). `on` is a join-key field on the BASE dataset; it is
 * matched against the joined dataset's entity key (see DATASET_KEY).
 *
 * Joined fields are referenced with a dotted name: "<alias>.<field>", where
 * alias defaults to the joined dataset's name.
 */
export interface Join {
  dataset: Dataset;
  /** Field on the BASE dataset holding the foreign key (e.g. 'account_id'). */
  on: string;
  /** Reference prefix for joined fields. Defaults to `dataset`. */
  alias?: string;
}

export interface ReportSpec {
  dataset: Dataset;
  /** Aggregate a single business record per id. Omit to query event history. */
  perRecord?: boolean;
  nativeCurrency?: string;
  joins?: Join[];
  measures: Measure[];
  dimensions: Dimension[];
  filters: Filter[];
  sort?: Sort[];
  limit?: number;
}

/**
 * The entity-identity column per dataset — the right-hand side of a join. The
 * event tables are append-only, so a join collapses each entity to its LATEST
 * attribute values via argMax(field, occurred_at) grouped by this key.
 */
const DATASET_KEY: Record<Dataset, string> = {
  deals: 'deal_id',
  leads: 'lead_id',
  activities: 'activity_id',
  revenue: 'deal_id',
  quotes: 'quote_id',
  contacts: 'contact_id',
  accounts: 'account_id',
  orders: 'order_id',
  invoices: 'invoice_id',
  tickets: 'ticket_id',
  campaigns: 'campaign_id',
  subscriptions: 'subscription_id',
  commissions: 'commission_id',
};

/** Thrown on any invalid / non-whitelisted spec. Mapped to HTTP 422 by callers. */
export class SpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpecError';
  }
}

// ── Field catalogue ─────────────────────────────────────────────────────────

type FieldType = 'string' | 'number' | 'money' | 'datetime';

interface FieldDef {
  /** Physical ClickHouse expression. For `money` this is resolved specially. */
  expr: string;
  label: string;
  type: FieldType;
  /** Allowed as a measure (aggregatable). */
  measurable?: boolean;
  /** Allowed as a dimension (group-by). */
  dimensionable?: boolean;
  /** Allowed in filters. */
  filterable?: boolean;
  /** Time dimension — enables timeGrain bucketing. */
  time?: boolean;
}

interface DatasetDef {
  table: string;
  /** Optional fixed predicate applied in addition to tenant scope (e.g. event-type gating). */
  baseWhere?: string;
  fields: Record<string, FieldDef>;
}

/**
 * The money base-currency expression, reused wherever an amount is aggregated.
 * `amountCol`/`baseCol` name the physical columns on the dataset's table.
 */
function money(amountCol: string, baseCol: string): string {
  return `if(base_currency != '', ${baseCol}, NULL) /*fx:${amountCol}*/`;
}

const DEAL_MONEY = money('amount', 'base_amount');
const QUOTE_MONEY = money('total', 'base_amount');
const ORDER_MONEY = money('total', 'base_amount');
const INVOICE_MONEY = money('total', 'base_amount');
const SUB_MONEY = money('mrr', 'base_amount');
const COMMISSION_MONEY = money('amount', 'base_amount');

const CATALOG: Record<Dataset, DatasetDef> = {
  deals: {
    table: 'deal_events',
    fields: {
      deal_id: { expr: 'deal_id', label: 'Deal', type: 'string', measurable: true, dimensionable: true, filterable: true },
      owner_id: { expr: 'owner_id', label: 'Owner', type: 'string', dimensionable: true, filterable: true },
      account_id: { expr: 'account_id', label: 'Account', type: 'string', dimensionable: true, filterable: true },
      pipeline_id: { expr: 'pipeline_id', label: 'Pipeline', type: 'string', dimensionable: true, filterable: true },
      stage_id: { expr: 'stage_id', label: 'Stage', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      currency: { expr: 'currency', label: 'Currency', type: 'string', dimensionable: true, filterable: true },
      amount: { expr: DEAL_MONEY, label: 'Amount', type: 'money', measurable: true, filterable: true },
      probability: { expr: 'probability', label: 'Probability', type: 'number', measurable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Occurred At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  // Real lead read-model (lead_events), populated from nexus.crm.leads events.
  leads: {
    table: 'lead_events',
    fields: {
      lead_id: { expr: 'lead_id', label: 'Lead', type: 'string', measurable: true, dimensionable: true, filterable: true },
      owner_id: { expr: 'owner_id', label: 'Owner', type: 'string', dimensionable: true, filterable: true },
      status: { expr: 'status', label: 'Status', type: 'string', dimensionable: true, filterable: true },
      source: { expr: 'source', label: 'Source', type: 'string', dimensionable: true, filterable: true },
      company: { expr: 'company', label: 'Company', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Created At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  contacts: {
    table: 'contact_events',
    fields: {
      contact_id: { expr: 'contact_id', label: 'Contact', type: 'string', measurable: true, dimensionable: true, filterable: true },
      account_id: { expr: 'account_id', label: 'Account', type: 'string', dimensionable: true, filterable: true },
      owner_id: { expr: 'owner_id', label: 'Owner', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Occurred At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  accounts: {
    table: 'account_events',
    fields: {
      account_id: { expr: 'account_id', label: 'Account', type: 'string', measurable: true, dimensionable: true, filterable: true },
      owner_id: { expr: 'owner_id', label: 'Owner', type: 'string', dimensionable: true, filterable: true },
      industry: { expr: 'industry', label: 'Industry', type: 'string', dimensionable: true, filterable: true },
      name: { expr: 'name', label: 'Name', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Occurred At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  orders: {
    table: 'order_events',
    fields: {
      order_id: { expr: 'order_id', label: 'Order', type: 'string', measurable: true, dimensionable: true, filterable: true },
      account_id: { expr: 'account_id', label: 'Account', type: 'string', dimensionable: true, filterable: true },
      deal_id: { expr: 'deal_id', label: 'Deal', type: 'string', dimensionable: true, filterable: true },
      quote_id: { expr: 'quote_id', label: 'Quote', type: 'string', dimensionable: true, filterable: true },
      status: { expr: 'status', label: 'Status', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      currency: { expr: 'currency', label: 'Currency', type: 'string', dimensionable: true, filterable: true },
      total: { expr: ORDER_MONEY, label: 'Order Value', type: 'money', measurable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Ordered At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  invoices: {
    table: 'invoice_events',
    fields: {
      invoice_id: { expr: 'invoice_id', label: 'Invoice', type: 'string', measurable: true, dimensionable: true, filterable: true },
      account_id: { expr: 'account_id', label: 'Account', type: 'string', dimensionable: true, filterable: true },
      status: { expr: 'status', label: 'Status', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      currency: { expr: 'currency', label: 'Currency', type: 'string', dimensionable: true, filterable: true },
      total: { expr: INVOICE_MONEY, label: 'Invoice Amount', type: 'money', measurable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Occurred At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  tickets: {
    table: 'ticket_events',
    fields: {
      ticket_id: { expr: 'ticket_id', label: 'Ticket', type: 'string', measurable: true, dimensionable: true, filterable: true },
      account_id: { expr: 'account_id', label: 'Account', type: 'string', dimensionable: true, filterable: true },
      assignee_id: { expr: 'assignee_id', label: 'Assignee', type: 'string', dimensionable: true, filterable: true },
      priority: { expr: 'priority', label: 'Priority', type: 'string', dimensionable: true, filterable: true },
      status: { expr: 'status', label: 'Status', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Occurred At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  campaigns: {
    table: 'campaign_events',
    fields: {
      campaign_id: { expr: 'campaign_id', label: 'Campaign', type: 'string', measurable: true, dimensionable: true, filterable: true },
      owner_id: { expr: 'owner_id', label: 'Owner', type: 'string', dimensionable: true, filterable: true },
      type: { expr: 'type', label: 'Type', type: 'string', dimensionable: true, filterable: true },
      status: { expr: 'status', label: 'Status', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      budget: { expr: 'budget', label: 'Budget', type: 'money', measurable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Occurred At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  subscriptions: {
    table: 'subscription_events',
    fields: {
      subscription_id: { expr: 'subscription_id', label: 'Subscription', type: 'string', measurable: true, dimensionable: true, filterable: true },
      account_id: { expr: 'account_id', label: 'Account', type: 'string', dimensionable: true, filterable: true },
      product_id: { expr: 'product_id', label: 'Product', type: 'string', dimensionable: true, filterable: true },
      plan_name: { expr: 'plan_name', label: 'Plan', type: 'string', dimensionable: true, filterable: true },
      status: { expr: 'status', label: 'Status', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      currency: { expr: 'currency', label: 'Currency', type: 'string', dimensionable: true, filterable: true },
      mrr: { expr: SUB_MONEY, label: 'MRR', type: 'money', measurable: true, filterable: true },
      arr: { expr: 'arr', label: 'ARR', type: 'money', measurable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Started At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  commissions: {
    table: 'commission_events',
    fields: {
      commission_id: { expr: 'commission_id', label: 'Commission', type: 'string', measurable: true, dimensionable: true, filterable: true },
      user_id: { expr: 'user_id', label: 'Rep', type: 'string', dimensionable: true, filterable: true },
      deal_id: { expr: 'deal_id', label: 'Deal', type: 'string', dimensionable: true, filterable: true },
      status: { expr: 'status', label: 'Status', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      currency: { expr: 'currency', label: 'Currency', type: 'string', dimensionable: true, filterable: true },
      amount: { expr: COMMISSION_MONEY, label: 'Commission', type: 'money', measurable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Occurred At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  activities: {
    table: 'activity_events',
    fields: {
      activity_id: { expr: 'activity_id', label: 'Activity', type: 'string', measurable: true, dimensionable: true, filterable: true },
      owner_id: { expr: 'owner_id', label: 'Owner', type: 'string', dimensionable: true, filterable: true },
      deal_id: { expr: 'deal_id', label: 'Deal', type: 'string', dimensionable: true, filterable: true },
      activity_type: { expr: 'activity_type', label: 'Activity Type', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Occurred At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  // Revenue is derived from won/lost deal events — same source as revenue.analytics.ts.
  revenue: {
    table: 'deal_events',
    baseWhere: `event_type IN ('deal.won', 'deal.lost')`,
    fields: {
      deal_id: { expr: 'deal_id', label: 'Deal', type: 'string', measurable: true, dimensionable: true, filterable: true },
      owner_id: { expr: 'owner_id', label: 'Owner', type: 'string', dimensionable: true, filterable: true },
      account_id: { expr: 'account_id', label: 'Account', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Outcome', type: 'string', dimensionable: true, filterable: true },
      currency: { expr: 'currency', label: 'Currency', type: 'string', dimensionable: true, filterable: true },
      amount: { expr: DEAL_MONEY, label: 'Revenue', type: 'money', measurable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Closed At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
  quotes: {
    table: 'quote_events',
    fields: {
      quote_id: { expr: 'quote_id', label: 'Quote', type: 'string', measurable: true, dimensionable: true, filterable: true },
      status: { expr: 'status', label: 'Quote Status', type: 'string', dimensionable: true, filterable: true },
      deal_id: { expr: 'deal_id', label: 'Deal', type: 'string', dimensionable: true, filterable: true },
      account_id: { expr: 'account_id', label: 'Account', type: 'string', dimensionable: true, filterable: true },
      event_type: { expr: 'event_type', label: 'Event Type', type: 'string', dimensionable: true, filterable: true },
      currency: { expr: 'currency', label: 'Currency', type: 'string', dimensionable: true, filterable: true },
      total: { expr: QUOTE_MONEY, label: 'Total', type: 'money', measurable: true, filterable: true },
      occurred_at: { expr: 'occurred_at', label: 'Occurred At', type: 'datetime', dimensionable: true, filterable: true, time: true },
    },
  },
};

const AGGS: readonly Agg[] = ['sum', 'count', 'count_distinct', 'avg', 'min', 'max'];
const TIME_GRAINS: readonly TimeGrain[] = ['day', 'week', 'month', 'quarter', 'year'];
const FILTER_OPS: readonly FilterOp[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'contains'];
const SQL_OP: Record<Exclude<FilterOp, 'in' | 'contains'>, string> = {
  eq: '=',
  neq: '!=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

const TIME_GRAIN_FN: Record<TimeGrain, string> = {
  day: 'toStartOfDay',
  week: 'toStartOfWeek',
  month: 'toStartOfMonth',
  quarter: 'toStartOfQuarter',
  year: 'toStartOfYear',
};

const MAX_LIMIT = 10000;
const DEFAULT_LIMIT = 1000;
/** Cap on cross-object joins per report — each adds a grouped subquery scan. */
const MAX_JOINS = 4;

// ── Field metadata (for the /fields endpoint) ───────────────────────────────

export interface FieldMeta {
  key: string;
  label: string;
  type: FieldType;
}
export interface DatasetFields {
  dataset: Dataset;
  table: string;
  measures: FieldMeta[];
  dimensions: FieldMeta[];
  filters: FieldMeta[];
  /** Datetime field keys that support timeGrain bucketing / period comparisons. */
  timeFields: string[];
}

export function isDataset(v: unknown): v is Dataset {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(CATALOG, v);
}

export function describeDataset(dataset: Dataset): DatasetFields {
  const def = CATALOG[dataset];
  const measures: FieldMeta[] = [];
  const dimensions: FieldMeta[] = [];
  const filters: FieldMeta[] = [];
  const timeFields: string[] = [];
  for (const [key, f] of Object.entries(def.fields)) {
    if (f.measurable) measures.push({ key, label: f.label, type: f.type });
    if (f.dimensionable) dimensions.push({ key, label: f.label, type: f.type });
    if (f.filterable) filters.push({ key, label: f.label, type: f.type });
    if (f.time) timeFields.push(key);
  }
  return { dataset, table: def.table, measures, dimensions, filters, timeFields };
}

/** All registered dataset keys. */
export function listDatasets(): Dataset[] {
  return Object.keys(CATALOG) as Dataset[];
}

/** Full catalog for the report-builder UI — every dataset + its fields. */
export function describeAllDatasets(): DatasetFields[] {
  return listDatasets().map(describeDataset);
}

export interface DatasetSmartMeta {
  dataset: Dataset;
  table: string;
  /** Primary time (datetime) field key, if the dataset has one. */
  timeField?: string;
  /** A sensible default measure for insights/time-series: prefer a money field, else count. */
  defaultMeasure: Measure;
  /** All money/number measure field keys (for insight sweeps). */
  numericMeasures: string[];
  /** Low-cardinality string dimensions useful for "top movers" breakdowns. */
  breakdownDimensions: string[];
}

/**
 * Smart-feature metadata for a dataset: the time field to bucket on, a default
 * measure, and candidate breakdown dimensions. Deterministic — derived from the
 * same whitelist the compiler enforces, so nothing here can widen the SQL surface.
 */
export function getDatasetSmartMeta(dataset: Dataset): DatasetSmartMeta {
  const def = CATALOG[dataset];
  let timeField: string | undefined;
  const numericMeasures: string[] = [];
  const breakdownDimensions: string[] = [];
  let moneyMeasure: string | undefined;
  for (const [key, f] of Object.entries(def.fields)) {
    if (f.time && !timeField) timeField = key;
    if (f.measurable && (f.type === 'money' || f.type === 'number')) {
      numericMeasures.push(key);
      if (f.type === 'money' && !moneyMeasure) moneyMeasure = key;
    }
    // Event-type + status + owner-like columns make good MoM breakdowns.
    if (f.dimensionable && f.type === 'string' && key !== timeField) breakdownDimensions.push(key);
  }
  const defaultMeasure: Measure = moneyMeasure
    ? { field: moneyMeasure, agg: 'sum' }
    : { field: '*', agg: 'count' };
  return { dataset, table: def.table, timeField, defaultMeasure, numericMeasures, breakdownDimensions };
}

// ── Compilation ─────────────────────────────────────────────────────────────

export interface CompiledColumn {
  key: string;
  label: string;
  type: FieldType;
}
export interface CompiledQuery {
  nativeCurrency?: string;
  sql: string;
  params: Record<string, unknown>;
  columns: CompiledColumn[];
}

/** ClickHouse identifiers we emit are all whitelisted, but validate output aliases too. */
const SAFE_ALIAS = /^[A-Za-z_][A-Za-z0-9_]{0,95}$/;

function assertArray(v: unknown, name: string): unknown[] {
  if (!Array.isArray(v)) throw new SpecError(`\`${name}\` must be an array`);
  if (v.length > 64) throw new SpecError(name + ' may have at most 64 entries');
  return v;
}

/**
 * Compile a ReportSpec into a parameterized ClickHouse query.
 * Throws SpecError on any structural or whitelist violation.
 */
// ── Safe formula compiler for calculated measures ───────────────────────────
// A tiny recursive-descent parser for arithmetic over measure aliases. The ONLY
// tokens accepted are numbers, identifiers (resolved to a whitelisted inner
// aggregate SQL by the caller), the operators + - * /, and parentheses — nothing
// else can reach the emitted SQL. Division is wrapped in nullIf(denominator, 0)
// so a zero denominator yields NULL instead of inf/nan.
type FormulaToken = { t: 'num' | 'id' | 'op'; v: string };

function tokenizeFormula(formula: string): FormulaToken[] {
  if (typeof formula !== 'string' || formula.length === 0 || formula.length > 500) {
    throw new SpecError('calculated measure: formula must be a non-empty string (<=500 chars)');
  }
  const tokens: FormulaToken[] = [];
  const re = /\s*([0-9]+(?:\.[0-9]+)?|[A-Za-z_][A-Za-z0-9_]*|[()+\-*/])/g;
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(formula)) !== null) {
    if (m.index !== lastIndex) {
      throw new SpecError(`calculated measure: illegal character near "${formula.slice(lastIndex, m.index + 1)}"`);
    }
    const v = m[1];
    if (/^[0-9]/.test(v)) tokens.push({ t: 'num', v });
    else if (/^[A-Za-z_]/.test(v)) tokens.push({ t: 'id', v });
    else tokens.push({ t: 'op', v });
    lastIndex = re.lastIndex;
  }
  if (lastIndex !== formula.length) throw new SpecError('calculated measure: illegal trailing character in formula');
  if (tokens.length === 0) throw new SpecError('calculated measure: empty formula');
  return tokens;
}

function compileFormula(formula: string, resolveId: (id: string) => string): string {
  const tokens = tokenizeFormula(formula);
  let pos = 0;
  const peek = (): FormulaToken | undefined => tokens[pos];
  const eat = (): FormulaToken => tokens[pos++];

  function parseExpr(): string {
    let left = parseTerm();
    while (peek() && (peek()!.v === '+' || peek()!.v === '-')) {
      const op = eat().v;
      left = `(${left} ${op} ${parseTerm()})`;
    }
    return left;
  }
  function parseTerm(): string {
    let left = parseFactor();
    while (peek() && (peek()!.v === '*' || peek()!.v === '/')) {
      const op = eat().v;
      const right = parseFactor();
      left = op === '/' ? `(${left} / nullIf(${right}, 0))` : `(${left} * ${right})`;
    }
    return left;
  }
  function parseFactor(): string {
    const t = peek();
    if (!t) throw new SpecError('calculated measure: unexpected end of formula');
    if (t.v === '-') { eat(); return `(-1 * ${parseFactor()})`; }
    if (t.v === '(') {
      eat();
      const inner = parseExpr();
      if (!peek() || peek()!.v !== ')') throw new SpecError('calculated measure: missing closing ")"');
      eat();
      return `(${inner})`;
    }
    if (t.t === 'num') { eat(); return t.v; }
    if (t.t === 'id') { eat(); return `(${resolveId(t.v)})`; }
    throw new SpecError(`calculated measure: unexpected token "${t.v}"`);
  }

  const out = parseExpr();
  if (pos !== tokens.length) throw new SpecError('calculated measure: trailing tokens in formula');
  return out;
}

/** A declared join, plus the joined fields a spec actually referenced. */
interface JoinState {
  def: DatasetDef;
  keyField: string;
  onExpr: string;
  sqlAlias: string;
  /** Joined fields actually referenced — only these get projected. */
  used: Map<string, FieldDef>;
}

/**
 * The whitelist-enforcing machinery shared by every compiler entry point:
 * parameter binding, join declaration, field resolution, and JOIN emission.
 *
 * This is the security boundary — nothing user-supplied reaches SQL except
 * through `bind` (parameterized) or a `resolveField` lookup against the
 * per-dataset field catalogue. Both aggregate reports and drill-down detail
 * queries go through it, so they cannot drift apart in what they allow.
 */
interface SpecContext {
  params: Record<string, unknown>;
  bind: (value: unknown) => string;
  resolveField: (field: unknown, role: string) => { key: string; def: FieldDef; expr: string };
  /** Emit LEFT JOINs for the declared joins whose fields were referenced. */
  joinClauses: () => string[];
}

function createSpecContext(
  dataset: Dataset,
  def: DatasetDef,
  joinsRaw: unknown,
  tenantId: string
): SpecContext {
  if (!tenantId?.trim()) throw new SpecError('tenantId is required');
  const params: Record<string, unknown> = { tenantId };
  let paramSeq = 0;
  const bind = (value: unknown): string => {
    const name = `p${paramSeq++}`;
    params[name] = value;
    return name;
  };

  const joinsIn = (joinsRaw === undefined ? [] : assertArray(joinsRaw, 'joins')) as Join[];
  if (joinsIn.length > MAX_JOINS) throw new SpecError(`at most ${MAX_JOINS} joins are supported`);
  const joinByAlias = new Map<string, JoinState>();
  joinsIn.forEach((j, i) => {
    if (!j || typeof j !== 'object') throw new SpecError('each join must be an object');
    if (!isDataset(j.dataset)) throw new SpecError(`unknown join dataset: ${JSON.stringify(j.dataset)}`);
    const onDef =
      typeof j.on === 'string' && Object.prototype.hasOwnProperty.call(def.fields, j.on)
        ? def.fields[j.on]
        : undefined;
    if (!onDef) {
      throw new SpecError(`join "on" field ${JSON.stringify(j.on)} is not a field on dataset "${dataset}"`);
    }
    const alias = j.alias ?? j.dataset;
    if (!SAFE_ALIAS.test(alias)) throw new SpecError(`invalid join alias: ${alias}`);
    if (joinByAlias.has(alias)) throw new SpecError(`duplicate join alias: ${alias}`);
    joinByAlias.set(alias, {
      def: CATALOG[j.dataset],
      keyField: DATASET_KEY[j.dataset],
      onExpr: onDef.expr,
      sqlAlias: `j${i}`,
      used: new Map(),
    });
  });

  /**
   * Resolve a spec field to its physical SQL expression. A dotted name
   * ("accounts.industry") resolves against a declared join and registers the
   * field for projection; a bare name resolves against the base dataset. Both
   * paths are whitelist-checked — nothing user-supplied reaches the SQL.
   */
  const resolveField = (field: unknown, role: string): { key: string; def: FieldDef; expr: string } => {
    if (typeof field !== 'string') {
      throw new SpecError(`field ${JSON.stringify(field)} is not allowed as a ${role} on dataset "${dataset}"`);
    }
    const dot = field.indexOf('.');
    if (dot > 0) {
      const alias = field.slice(0, dot);
      const fname = field.slice(dot + 1);
      const js = joinByAlias.get(alias);
      if (!js) {
        throw new SpecError(`unknown join alias "${alias}" in field "${field}" — declare it in spec.joins`);
      }
      if (!Object.prototype.hasOwnProperty.call(js.def.fields, fname)) {
        throw new SpecError(`field "${fname}" is not allowed as a ${role} on joined dataset "${alias}"`);
      }
      const fd = js.def.fields[fname];
      js.used.set(fname, fd);
      const outKey = `${alias}_${fname}`;
      if (!SAFE_ALIAS.test(outKey)) throw new SpecError(`invalid joined field alias: ${outKey}`);
      return { key: outKey, def: fd, expr: `${js.sqlAlias}.${js.sqlAlias}_${fname}` };
    }
    if (!Object.prototype.hasOwnProperty.call(def.fields, field)) {
      throw new SpecError(`field "${field}" is not allowed as a ${role} on dataset "${dataset}"`);
    }
    return { key: field, def: def.fields[field], expr: def.fields[field].expr };
  };

  // Emit only the joins whose fields were actually referenced. Each collapses
  // the append-only event table to ONE row per entity carrying its LATEST
  // attribute values (argMax over occurred_at), then LEFT JOINs on the base
  // dataset's foreign key. Projected columns are prefixed with the join's SQL
  // alias so they can never collide with a base column.
  const joinClauses = (): string[] => {
    const out: string[] = [];
    for (const js of joinByAlias.values()) {
      if (js.used.size === 0) continue;
      const projected = [...js.used.entries()].map(
        ([fname, fdef]) => `argMax(${fdef.expr}, occurred_at) AS ${js.sqlAlias}_${fname}`
      );
      out.push(
        [
          `LEFT JOIN (`,
          `  SELECT ${js.keyField} AS ${js.sqlAlias}_key, ${projected.join(', ')}`,
          `  FROM ${js.def.table}`,
          `  WHERE tenant_id = {tenantId:String}${js.def.baseWhere ? ` AND ${js.def.baseWhere}` : ''}`,
          `  GROUP BY ${js.keyField}`,
          `) AS ${js.sqlAlias} ON ${js.onExpr} = ${js.sqlAlias}.${js.sqlAlias}_key`,
        ].join('\n')
      );
    }
    return out;
  };

  return { params, bind, resolveField, joinClauses };
}

/**
 * The raw catalog describes events. An opt-in record report groups them BEFORE
 * applying user filters, so an earlier stage or priority cannot resurrect a row.
 * Fields on sparse lifecycle events (e.g. an assignment with no priority) do
 * not erase known data. Event time, lifecycle order and business values break
 * ties consistently even when delivery is out of order or repeated. The UUID
 * generated on insert is deliberately absent from the ordering.
 */
// A native amount is only meaningful inside one bound currency and one table.
function nativeScope(spec: Record<string, unknown>, params: Record<string,unknown>, where: string[]) {
  if (spec.nativeCurrency === undefined) return;
  if ((spec.dataset !== 'deals' && spec.dataset !== 'invoices' && spec.dataset !== 'orders') || typeof spec.nativeCurrency !== 'string' ||
      !/^[A-Z]{3}$/.test(spec.nativeCurrency) || (Array.isArray(spec.joins) && spec.joins.length)) {
    throw new SpecError('Native reports require a single invoice, order or deal currency without joins');
  }
  params.nativeCurrency = spec.nativeCurrency;
  where.push('currency = {nativeCurrency:String}');
}

// Reduce a whole row at once, including intentionally cleared links. Only
// authoritative snapshots carry ledger_ms. Activity timestamps and replays
// must never roll back a newer source revision.
export function ledgerRecords(dataset: 'orders' | 'contacts', currentOnly = false, restrictIds = false): string {
  const key = DATASET_KEY[dataset];
  const columns = Object.keys(CATALOG[dataset].fields).filter(field => field !== key);
  if (dataset === 'orders') columns.push('base_amount', 'base_currency');
  const visible = dataset === 'orders' ? "status != 'CANCELLED'" : "event_type != 'contact.deleted_snapshot'";
  return `(
    SELECT tenant_id, ${key}, latest_revision, ${columns.map((name, i) => `tupleElement(state, ${i + 1}) AS ${name}`).join(', ')}
    FROM (
      SELECT tenant_id, ${key}, max(ledger_us) AS latest_revision,
             argMax(tuple(${columns.join(', ')}), tuple(ledger_us, ledger_ms)) AS state
      FROM ${CATALOG[dataset].table}
      WHERE tenant_id = {tenantId:String} AND ${key} != '' AND ledger_ms > 0
        ${restrictIds ? `AND ${key} IN {ids:Array(String)}` : ''}
      GROUP BY tenant_id, ${key}
    )
    ${currentOnly ? 'WHERE ' + visible : ''}
  ) AS records`;
}

export function reportSource(dataset: Dataset, perRecord: unknown): string {
  const def = CATALOG[dataset];
  if (perRecord === undefined || perRecord === false) {
    // Rebuilding current state must never manufacture extra activity in event reports.
    // Legacy sent/paid events omitted currency and were ingested as USD.
    // Use the immutable creation currency for history too. A missing creation
    // yields an empty code and fails conversion instead of implying USD.
    if (dataset === 'invoices') {
      return `(
        SELECT e.tenant_id, e.invoice_id, e.account_id, e.status, e.event_type,
               e.total, e.occurred_at, e.base_amount, e.base_currency,
               argMaxIf(e.currency, e.occurred_at, e.event_type = 'invoice.created')
                 OVER (PARTITION BY e.tenant_id, e.invoice_id) AS currency
        FROM invoice_events AS e
        WHERE e.tenant_id = {tenantId:String} AND e.invoice_id != '' AND e.ledger_ms = 0
      ) AS events`;
    }
    if (dataset === 'quotes' || dataset === 'leads' || dataset === 'orders' || dataset === 'contacts') {
      return `(SELECT * FROM ${def.table} WHERE ledger_ms = 0) AS events`;
    }
    return def.table === 'deal_events' ? '(SELECT * FROM deal_events WHERE is_baseline = 0) AS events' : def.table;
  }
  if (perRecord !== true) throw new SpecError('perRecord must be boolean');

  const key = DATASET_KEY[dataset];
  const fields = Object.keys(def.fields).filter((name) => name !== key);
  const condition: Record<string, string> = {};
  let having = '';
  let precedence = '0';
  switch (dataset) {
    case 'orders':
    case 'contacts':
      return ledgerRecords(dataset, true);
    case 'deals':
      return dealRecords('open');
    case 'invoices':
      // Invoice issuance is distinct from collections. invoice.sent carries
      // the issued net amount and the creation event carries the currency.
      condition.currency = "(e.event_type = 'invoice.created' OR e.ledger_ms > 0)";
      condition.event_type = condition.status = condition.total = condition.occurred_at =
        "e.event_type = 'invoice.sent'";
      having = "HAVING countIf(e.event_type = 'invoice.sent') > 0";
      break;
    case 'quotes':
      condition.total = condition.currency = "(e.event_type IN ('quote.created', 'quote.created_from_rfq') OR e.ledger_ms > 0)";
      having = "HAVING argMax(e.event_type, ORDER_KEY) != 'quote.archived_snapshot'";
      precedence = "multiIf(e.event_type IN ('quote.accepted', 'quote.rejected'), 2, e.event_type = 'quote.sent', 1, 0)";
      break;
    case 'commissions':
      condition.currency = condition.amount = "e.event_type = 'commission.calculated'";
      precedence = "multiIf(e.event_type = 'commission.clawback', 2, e.event_type = 'commission.approved', 1, 0)";
      break;
    case 'tickets':
      precedence = "e.event_type != 'ticket.created'";
      break;
    case 'leads':
      // Preserve acquisition time while taking source corrections from the latest non-empty row.
      condition.occurred_at = "(e.event_type IN ('lead.created', 'lead.captured') OR e.ledger_ms > 0)";
      having = "HAVING countIf(e.event_type IN ('lead.created', 'lead.captured') OR e.ledger_ms > 0) > 0";
      break;
    default:
      throw new SpecError('perRecord is unavailable on this dataset');
  }
  // Keep private FX columns in the projection. The aggregate expressions
  // reference them even though report authors cannot request them by name.
  // Choose the same source event for all three amounts and currencies.
  const monetaryEvent = condition.amount ?? condition.total;
  if (monetaryEvent) {
    fields.push('base_amount', 'base_currency');
    condition.base_amount = condition.base_currency = monetaryEvent;
  }
  // Quote snapshots cover every financial write. A delayed sales event can
  // have a newer publication time while carrying an older amount or status.
  const clock = dataset === 'quotes' ? 'e.ledger_ms, e.ledger_us, ' : ['leads', 'invoices'].includes(dataset)
    ? 'greatest(toUnixTimestamp64Milli(e.occurred_at), e.ledger_ms), e.ledger_ms, '
    : '';
  const order = `tuple(${clock}e.occurred_at, ${precedence}, ${fields.map((f) => 'e.' + f).join(', ')})`;
  const projected = fields.map((name) => {
    const predicate = condition[name] ?? (def.fields[name].type === 'string' ? `e.${name} != ''` : '1');
    const aggregate = dataset === 'leads' && name === 'occurred_at' ? 'argMinIf' : 'argMaxIf';
    return `${aggregate}(e.${name}, ${order}, ${predicate}) AS ${name}`;
  });
  return `(
    SELECT e.tenant_id AS tenant_id, e.${key} AS ${key}, ${projected.join(', ')}
    FROM ${def.table} AS e
    WHERE e.tenant_id = {tenantId:String} AND e.${key} != ''
    GROUP BY e.tenant_id, e.${key}
    ${having.replaceAll('ORDER_KEY', order)}
  ) AS records`;
}

export function compileReportSpec(spec: unknown, tenantId: string): CompiledQuery {
  if (!spec || typeof spec !== 'object') throw new SpecError('spec must be an object');
  const s = spec as Record<string, unknown>;

  if (!isDataset(s.dataset)) {
    throw new SpecError(`unknown dataset: ${JSON.stringify(s.dataset)}`);
  }
  const def = CATALOG[s.dataset];

  const measuresIn = assertArray(s.measures ?? [], 'measures') as Measure[];
  const dimensionsIn = assertArray(s.dimensions ?? [], 'dimensions') as Dimension[];
  const filtersIn = assertArray(s.filters ?? [], 'filters') as Filter[];
  const sortIn = (s.sort === undefined ? [] : assertArray(s.sort, 'sort')) as Sort[];

  if (measuresIn.length === 0 && dimensionsIn.length === 0) {
    throw new SpecError('spec must include at least one measure or dimension');
  }

  const ctx = createSpecContext(s.dataset, def, s.joins, tenantId);
  const { params, bind, resolveField } = ctx;

  const selectParts: string[] = [];
  const groupByParts: string[] = [];
  const columns: CompiledColumn[] = [];
  // Map an output key back to its emitted SQL alias so ORDER BY can reference it.
  const outputAlias = new Map<string, string>();

  // Dimensions (with optional time bucketing) → SELECT + GROUP BY
  for (const dim of dimensionsIn) {
    if (!dim || typeof dim !== 'object') throw new SpecError('each dimension must be an object');
    const { key, def: fd, expr: physExpr } = resolveField(dim.field, 'dimension');
    if (!fd.dimensionable) throw new SpecError(`field "${key}" cannot be used as a dimension`);

    let expr = physExpr;
    let outKey = key;
    let outType: FieldType = fd.type;
    if (dim.timeGrain !== undefined) {
      if (!fd.time) throw new SpecError(`field "${key}" does not support timeGrain`);
      if (!TIME_GRAINS.includes(dim.timeGrain)) {
        throw new SpecError(`invalid timeGrain: ${JSON.stringify(dim.timeGrain)}`);
      }
      expr = `${TIME_GRAIN_FN[dim.timeGrain]}(${physExpr})`;
      outKey = `${key}_${dim.timeGrain}`;
      outType = 'datetime';
    }
    if (!SAFE_ALIAS.test(outKey)) throw new SpecError(`invalid dimension alias: ${outKey}`);
    selectParts.push(`${expr} AS ${outKey}`);
    groupByParts.push(outKey);
    columns.push({ key: outKey, label: fd.label, type: outType });
    outputAlias.set(outKey, outKey);
  }

  // Measures → aggregated SELECT
  const usedAliases = new Set<string>(groupByParts);
  // Base measures record their inner aggregate SQL here so a later calculated
  // measure can reference them by alias and combine them arithmetically.
  const aliasInner = new Map<string, string>();
  for (const m of measuresIn) {
    if (!m || typeof m !== 'object') throw new SpecError('each measure must be an object');

    // ── Calculated / formula measure ─────────────────────────────────────────
    // A safe arithmetic expression (+ - * / and parens) over the aliases of
    // measures defined EARLIER in this spec — e.g. win_rate = "won / total".
    // Division is div-by-zero guarded (→ NULL). No raw field or SQL ever reaches
    // the string beyond the whitelisted inner aggregates.
    if (typeof m.formula === 'string') {
      let alias = m.alias ?? 'calc';
      if (!SAFE_ALIAS.test(alias)) throw new SpecError(`invalid measure alias: ${alias}`);
      if (usedAliases.has(alias)) {
        let n = 2;
        while (usedAliases.has(`${alias}_${n}`)) n++;
        alias = `${alias}_${n}`;
      }
      const sqlExpr = compileFormula(m.formula, (id) => {
        const innerExpr = aliasInner.get(id);
        if (!innerExpr) {
          throw new SpecError(`calculated measure references unknown measure "${id}" (define it earlier in the spec)`);
        }
        return innerExpr;
      });
      usedAliases.add(alias);
      selectParts.push(`${sqlExpr} AS ${alias}`);
      columns.push({ key: alias, label: prettyLabel(m.alias ?? 'calculated'), type: 'number' });
      outputAlias.set(alias, alias);
      continue;
    }

    if (!AGGS.includes(m.agg)) throw new SpecError(`invalid agg: ${JSON.stringify(m.agg)}`);

    let inner: string;
    let outType: FieldType;
    let defaultKey: string;
    if (m.agg === 'count') {
      // count() ignores the field; allow "*" or any whitelisted field.
      if (m.field && m.field !== '*') resolveField(m.field, 'measure');
      inner = 'count()';
      outType = 'number';
      defaultKey = 'count';
    } else {
      const { key, def: fd, expr: physExpr } = resolveField(m.field, 'measure');
      if (!fd.measurable) throw new SpecError(`field "${key}" cannot be used as a measure`);
      if ((m.agg === 'sum' || m.agg === 'avg') && fd.type === 'string') {
        throw new SpecError(`agg "${m.agg}" is not valid for string field "${key}"`);
      }
      const fn = m.agg === 'count_distinct' ? 'countDistinct' : m.agg;
      inner = `${fn}(${physExpr})`;
      outType = m.agg === 'count_distinct' ? 'number' : fd.type === 'money' ? 'money' : 'number';
      defaultKey = `${m.agg}_${key}`;
    }

    let alias = m.alias ?? defaultKey;
    if (!SAFE_ALIAS.test(alias)) throw new SpecError(`invalid measure alias: ${alias}`);
    // De-duplicate colliding aliases deterministically.
    if (usedAliases.has(alias)) {
      let n = 2;
      while (usedAliases.has(`${alias}_${n}`)) n++;
      alias = `${alias}_${n}`;
    }
    usedAliases.add(alias);
    aliasInner.set(alias, inner);
    selectParts.push(`${inner} AS ${alias}`);
    columns.push({ key: alias, label: prettyLabel(m.alias ?? defaultKey), type: outType });
    outputAlias.set(alias, alias);
  }

  // WHERE — tenant scope + fixed base predicate + user filters (all parameterized)
  const whereParts: string[] = [`tenant_id = {tenantId:String}`];
  if (def.baseWhere) whereParts.push(def.baseWhere);
  nativeScope(s, params, whereParts);

  for (const f of filtersIn) {
    if (!f || typeof f !== 'object') throw new SpecError('each filter must be an object');
    if (!FILTER_OPS.includes(f.op)) throw new SpecError(`invalid filter op: ${JSON.stringify(f.op)}`);
    const { key, def: fd, expr: physExpr } = resolveField(f.field, 'filter');
    if (!fd.filterable) throw new SpecError(`field "${key}" cannot be used in a filter`);
    whereParts.push(compileFilter(fd, physExpr, f, bind));
  }

  // ORDER BY — only over emitted output columns.
  const orderParts: string[] = [];
  for (const srt of sortIn) {
    if (!srt || typeof srt !== 'object') throw new SpecError('each sort must be an object');
    const aliasKey = outputAlias.get(srt.field as string);
    if (!aliasKey) {
      throw new SpecError(`sort field "${String(srt.field)}" is not a selected measure or dimension`);
    }
    const dir = srt.dir === 'desc' ? 'DESC' : srt.dir === 'asc' ? 'ASC' : undefined;
    if (!dir) throw new SpecError(`invalid sort dir: ${JSON.stringify(srt.dir)}`);
    orderParts.push(`${aliasKey} ${dir}`);
  }

  // LIMIT — clamped, bound as a param.
  let limit = DEFAULT_LIMIT;
  if (s.limit !== undefined) {
    const n = Number(s.limit);
    if (!Number.isFinite(n) || n <= 0) throw new SpecError(`invalid limit: ${JSON.stringify(s.limit)}`);
    limit = Math.min(Math.floor(n), MAX_LIMIT);
  }

  const sql = [
    `SELECT ${selectParts.join(', ')}`,
    `FROM ${reportSource(s.dataset, s.perRecord)}`,
    ...ctx.joinClauses(),
    `WHERE ${whereParts.join(' AND ')}`,
    groupByParts.length ? `GROUP BY ${groupByParts.join(', ')}` : '',
    orderParts.length ? `ORDER BY ${orderParts.join(', ')}` : '',
    `LIMIT ${limit}`,
  ]
    .filter(Boolean)
    .join('\n');

  if (params.nativeCurrency) {
    return { sql: s.dataset === 'deals' ? sql.split(DEAL_MONEY).join('amount') : sql.split(s.dataset === 'orders' ? ORDER_MONEY : INVOICE_MONEY).join('total'), params, columns, nativeCurrency: String(params.nativeCurrency) };
  }
  return { sql, params, columns };
}

// ── Drill-down ──────────────────────────────────────────────────────────────

/**
 * One clicked coordinate: the dimension and the value the user clicked on.
 * `timeGrain` must match the grain the chart grouped by, so the bucket the user
 * sees is the bucket we filter to.
 */
export interface DrillPoint {
  field: string;
  timeGrain?: TimeGrain;
  value: unknown;
}

/**
 * "Show me the rows behind this bar." Same dataset/joins/filters as the report
 * that produced the chart, plus the clicked coordinates — but NOT aggregated.
 */
export interface DrillDownSpec {
  dataset: Dataset;
  perRecord?: boolean;
  nativeCurrency?: string;
  joins?: Join[];
  /** The originating report's filters, so the drill-down respects its scope. */
  filters?: Filter[];
  /** The clicked coordinates. Empty means "all rows matching filters". */
  at?: DrillPoint[];
  /** Detail columns to return. Defaults to every field on the base dataset. */
  columns?: string[];
  sort?: Sort[];
  limit?: number;
}

/** Detail rows are read by humans, so they get a much tighter cap than aggregates. */
const DRILL_DEFAULT_LIMIT = 100;
const DRILL_MAX_LIMIT = 1000;

/**
 * Compile a drill-down into parameterized ClickHouse SQL: the individual rows
 * underlying one aggregated point.
 *
 * Reuses the exact whitelist/binding machinery as `compileReportSpec` via
 * `createSpecContext`, so a drill-down can never reach a field an aggregate
 * report could not.
 */
export function compileDrillDown(spec: unknown, tenantId: string): CompiledQuery {
  if (!spec || typeof spec !== 'object') throw new SpecError('spec must be an object');
  const s = spec as Record<string, unknown>;

  if (!isDataset(s.dataset)) {
    throw new SpecError(`unknown dataset: ${JSON.stringify(s.dataset)}`);
  }
  const def = CATALOG[s.dataset];

  const ctx = createSpecContext(s.dataset, def, s.joins, tenantId);
  const { params, bind, resolveField } = ctx;

  const filtersIn = (s.filters === undefined ? [] : assertArray(s.filters, 'filters')) as Filter[];
  const atIn = (s.at === undefined ? [] : assertArray(s.at, 'at')) as DrillPoint[];
  const sortIn = (s.sort === undefined ? [] : assertArray(s.sort, 'sort')) as Sort[];
  const columnsIn = s.columns === undefined ? undefined : (assertArray(s.columns, 'columns') as string[]);

  // ── SELECT — the detail columns (no aggregation, no GROUP BY) ─────────────
  const selectParts: string[] = [];
  const columns: CompiledColumn[] = [];
  const outputAlias = new Map<string, string>();

  const addColumn = (field: string): void => {
    const { key, def: fd, expr } = resolveField(field, 'column');
    if (outputAlias.has(key)) return; // tolerate duplicates rather than erroring
    if (!SAFE_ALIAS.test(key)) throw new SpecError(`invalid column alias: ${key}`);
    selectParts.push(`${expr} AS ${key}`);
    columns.push({ key, label: fd.label, type: fd.type });
    outputAlias.set(key, key);
  };

  if (columnsIn && columnsIn.length > 0) {
    for (const c of columnsIn) addColumn(c);
  } else {
    // Default: the whole base row. Joined fields are opt-in via `columns`,
    // since a join exists mainly to filter/label rather than to widen output.
    for (const fname of Object.keys(def.fields)) addColumn(fname);
  }

  // ── WHERE — tenant scope, base predicate, report filters, clicked point ───
  const whereParts: string[] = [`tenant_id = {tenantId:String}`];
  if (def.baseWhere) whereParts.push(def.baseWhere);
  nativeScope(s, params, whereParts);

  for (const f of filtersIn) {
    if (!f || typeof f !== 'object') throw new SpecError('each filter must be an object');
    if (!FILTER_OPS.includes(f.op)) throw new SpecError(`invalid filter op: ${JSON.stringify(f.op)}`);
    const { key, def: fd, expr } = resolveField(f.field, 'filter');
    if (!fd.filterable) throw new SpecError(`field "${key}" cannot be used in a filter`);
    whereParts.push(compileFilter(fd, expr, f, bind));
  }

  for (const pt of atIn) {
    if (!pt || typeof pt !== 'object') throw new SpecError('each `at` entry must be an object');
    const { key, def: fd, expr } = resolveField(pt.field, 'drill-down point');
    if (!fd.filterable) throw new SpecError(`field "${key}" cannot be used in a filter`);

    if (pt.timeGrain !== undefined) {
      // Match the chart's bucket: compare the SAME truncation the report grouped
      // by, so clicking "March" returns exactly March's rows.
      if (!fd.time) throw new SpecError(`field "${key}" does not support timeGrain`);
      if (!TIME_GRAINS.includes(pt.timeGrain)) {
        throw new SpecError(`invalid timeGrain: ${JSON.stringify(pt.timeGrain)}`);
      }
      const name = bind(String(pt.value ?? ''));
      whereParts.push(
        `${TIME_GRAIN_FN[pt.timeGrain]}(${expr}) = ${TIME_GRAIN_FN[pt.timeGrain]}(parseDateTime64BestEffort({${name}:String}))`
      );
      continue;
    }
    whereParts.push(compileFilter(fd, expr, { field: pt.field, op: 'eq', value: pt.value }, bind));
  }

  // ── ORDER BY — over emitted columns; default to newest-first when possible ─
  const orderParts: string[] = [];
  for (const srt of sortIn) {
    if (!srt || typeof srt !== 'object') throw new SpecError('each sort must be an object');
    const aliasKey = outputAlias.get(srt.field as string);
    if (!aliasKey) throw new SpecError(`sort field "${String(srt.field)}" is not a selected column`);
    const dir = srt.dir === 'desc' ? 'DESC' : srt.dir === 'asc' ? 'ASC' : undefined;
    if (!dir) throw new SpecError(`invalid sort dir: ${JSON.stringify(srt.dir)}`);
    orderParts.push(`${aliasKey} ${dir}`);
  }
  if (orderParts.length === 0) {
    const timeKey = Object.keys(def.fields).find((f) => def.fields[f].time && outputAlias.has(f));
    if (timeKey) orderParts.push(`${timeKey} DESC`);
  }

  let limit = DRILL_DEFAULT_LIMIT;
  if (s.limit !== undefined) {
    const n = Number(s.limit);
    if (!Number.isFinite(n) || n <= 0) throw new SpecError(`invalid limit: ${JSON.stringify(s.limit)}`);
    limit = Math.min(Math.floor(n), DRILL_MAX_LIMIT);
  }

  const sql = [
    `SELECT ${selectParts.join(', ')}`,
    `FROM ${reportSource(s.dataset, s.perRecord)}`,
    ...ctx.joinClauses(),
    `WHERE ${whereParts.join(' AND ')}`,
    orderParts.length ? `ORDER BY ${orderParts.join(', ')}` : '',
    `LIMIT ${limit}`,
  ]
    .filter(Boolean)
    .join('\n');

  if (params.nativeCurrency) {
    return { sql: s.dataset === 'deals' ? sql.split(DEAL_MONEY).join('amount') : sql.split(s.dataset === 'orders' ? ORDER_MONEY : INVOICE_MONEY).join('total'), params, columns, nativeCurrency: String(params.nativeCurrency) };
  }
  return { sql, params, columns };
}

function compileFilter(
  fd: FieldDef,
  /** Physical SQL expression for the field (base column, or a joined j0.j0_x). */
  fieldExpr: string,
  f: Filter,
  bind: (value: unknown) => string
): string {
  const chType = clickhouseParamType(fd.type);

  if (f.op === 'in') {
    if (fd.type === 'datetime') throw new SpecError(`filter op "in" is not supported for datetime fields`);
    if (!Array.isArray(f.value)) throw new SpecError(`filter op "in" requires an array value`);
    if (f.value.length === 0) throw new SpecError(`filter op "in" requires a non-empty array`);
    if (f.value.length > 1000) throw new SpecError('in filter may have at most 1000 values');
    const coerced = f.value.map((v) => coerceScalar(fd.type, v));
    const name = bind(coerced);
    return `${fieldExpr} IN ({${name}:Array(${chType})})`;
  }

  if (f.op === 'contains') {
    if (fd.type !== 'string') throw new SpecError(`filter op "contains" requires a string field`);
    const name = bind(String(f.value ?? ''));
    return `positionCaseInsensitive(${fieldExpr}, {${name}:String}) > 0`;
  }

  // Datetime columns are DateTime64 — bind the value as a String and parse it in
  // SQL, matching the existing analytics (parseDateTime64BestEffort).
  if (fd.type === 'datetime') {
    const name = bind(String(f.value ?? ''));
    return `${fieldExpr} ${SQL_OP[f.op]} parseDateTime64BestEffort({${name}:String})`;
  }

  const name = bind(coerceScalar(fd.type, f.value));
  return `${fieldExpr} ${SQL_OP[f.op]} {${name}:${chType}}`;
}

function clickhouseParamType(t: FieldType): string {
  switch (t) {
    case 'number':
    case 'money':
      return 'Float64';
    case 'datetime':
      return 'String'; // parsed via parseDateTime64BestEffort? no — compared as bound string against DateTime column
    case 'string':
    default:
      return 'String';
  }
}

function coerceScalar(t: FieldType, v: unknown): unknown {
  if (t === 'number' || t === 'money') {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new SpecError(`expected a numeric filter value, got ${JSON.stringify(v)}`);
    return n;
  }
  return v === null || v === undefined ? '' : String(v);
}

function prettyLabel(key: string): string {
  return key
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}
