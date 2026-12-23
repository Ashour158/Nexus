import { reportFx } from './report-fx.js';
import type { ClickHouseClient } from '@clickhouse/client';
import { SpecError, compileDrillDown, compileReportSpec, type CompiledColumn, type CompiledQuery } from './query.compiler.js';

export interface QueryResult {
  baseCurrency?: string | null;
  fxAsOf?: string | null;
  columns: CompiledColumn[];
  rows: Array<Record<string, unknown>>;
}

/** Raised when ClickHouse itself fails — callers map this to HTTP 502. */
export class QueryExecutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryExecutionError';
  }
}

/**
 * Flexible query engine over the ClickHouse event read-model.
 * Compilation (whitelist/injection guard) throws SpecError; execution failures
 * throw QueryExecutionError. Never fabricates rows on failure.
 */
export function createQueryAnalyticsService(client: ClickHouseClient) {
  /** Execute a compiled query and normalize its rows to the declared columns. */
  const execute = async (compiled: CompiledQuery): Promise<QueryResult> => {
    const fx = compiled.sql.includes('/*fx:') ? await reportFx(String(compiled.params.tenantId)) : null;
    if (fx && !fx.metadata.baseCurrency) {
      throw new SpecError('Configure a base currency or select a single native currency for deals or invoices.');
    }
    // Never allow sum(Nullable(...)) to silently omit an unpriced currency.
    // Fail the entire query, including scheduled exports and money filters.
    const sql = fx ? compiled.sql.replace(/if\(base_currency != '', base_amount, NULL\) \/\*fx:(amount|total|mrr)\*\//g,
      (_, column) => {
        const value = fx.amount(column);
        return `(${value} + throwIf(isNull(${value}), 'REPORT_MISSING_RATE'))`;
      }) : compiled.sql;
    let rows: Array<Record<string, unknown>>;
    try {
      const res = await client.query({
        query: sql,
        clickhouse_settings: {
          max_execution_time: 10,
          max_memory_usage: '268435456',
          max_rows_to_read: '5000000',
          max_result_rows: '10000',
          max_result_bytes: '16777216',
          read_overflow_mode: 'throw',
          result_overflow_mode: 'throw',
          timeout_overflow_mode: 'throw',
          prefer_column_name_to_alias: 1,
        },
        format: 'JSONEachRow',
        query_params: { ...compiled.params, ...fx?.params },
      });
      rows = (await res.json()) as Array<Record<string, unknown>>;
    } catch (err) {
      if ((err as Error)?.message?.includes('REPORT_MISSING_RATE')) {
        throw new SpecError('A currency or exchange rate is missing. Select one native currency for deals or invoices or configure the missing rate in Settings.');
      }
      throw new QueryExecutionError('Report execution failed or exceeded its resource limits.');
    }

    // Normalize numeric columns (ClickHouse returns Decimals as strings).
    const numericKeys = new Set(
      compiled.columns.filter((c) => c.type === 'number' || c.type === 'money').map((c) => c.key)
    );
    const normalized = rows.map((row) => {
      const out: Record<string, unknown> = {};
      for (const col of compiled.columns) {
        const v = row[col.key];
        out[col.key] = numericKeys.has(col.key) && v !== null && v !== undefined ? Number(v) : v;
      }
      return out;
    });

    return { ...fx?.metadata, ...(compiled.nativeCurrency ? { baseCurrency: compiled.nativeCurrency, fxAsOf: null } : {}), columns: compiled.columns, rows: normalized };
  };

  return {
    async runReport(tenantId: string, spec: unknown): Promise<QueryResult> {
      // Throws SpecError (→422) on a bad spec; do NOT catch here.
      return execute(compileReportSpec(spec, tenantId));
    },

    /**
     * The detail rows behind one aggregated point — what a user gets by clicking
     * a bar. Same whitelist and tenant scoping as runReport.
     */
    async runDrillDown(tenantId: string, spec: unknown): Promise<QueryResult> {
      return execute(compileDrillDown(spec, tenantId));
    },
  };
}
