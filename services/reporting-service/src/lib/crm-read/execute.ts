import { Decimal } from 'decimal.js';
import type { Pool } from 'pg';

/**
 * The single gate every report query passes through.
 *
 * Reports are read-only by construction: the SQL is built here (never from user
 * input), it must be a single SELECT/WITH statement, and it runs on the CRM
 * read replica with a statement timeout set on the pool. Values arrive from
 * Postgres as `numeric` strings; money is rounded once, at the edge, with
 * Decimal (never float arithmetic on the way in).
 */

export interface ReportQuery {
  /** Stable name, used in logs and in the response's query timings. */
  name: string;
  sql: string;
  params: unknown[];
}

export interface ReportQueryResult<T extends Record<string, unknown> = Record<string, unknown>> {
  rows: T[];
  durationMs: number;
}

export type SqlExecutor = <T extends Record<string, unknown>>(
  query: ReportQuery
) => Promise<ReportQueryResult<T>>;

export class ReportQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportQueryError';
  }
}

const READ_ONLY_STATEMENT = /^\s*(?:with|select)\b/i;

export function assertReadOnly(sql: string): void {
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (!READ_ONLY_STATEMENT.test(trimmed)) {
    throw new ReportQueryError('Report queries must be a single SELECT or WITH statement');
  }
  if (trimmed.includes(';')) {
    throw new ReportQueryError('Report queries must be a single statement');
  }
}

export async function runReportQuery<T extends Record<string, unknown>>(
  pool: Pick<Pool, 'query'>,
  query: ReportQuery
): Promise<ReportQueryResult<T>> {
  assertReadOnly(query.sql);
  const startedAt = process.hrtime.bigint();
  const result = await pool.query<T>(query.sql, query.params);
  const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  return { rows: result.rows, durationMs: Math.round(durationMs * 10) / 10 };
}

/** Build an executor bound to one pool, so reports never reach for globals. */
export function executorFor(pool: Pick<Pool, 'query'>): SqlExecutor {
  return <T extends Record<string, unknown>>(query: ReportQuery) => runReportQuery<T>(pool, query);
}

export function toNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  try {
    const parsed = new Decimal(value as string | number);
    return parsed.isFinite() ? parsed.toNumber() : fallback;
  } catch {
    return fallback;
  }
}

/** Money: two decimals, half-up, computed in Decimal. */
export function money(value: unknown): number {
  return new Decimal(toNumber(value)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

/** Percentages and day counts: one decimal. */
export function ratio(value: unknown): number {
  return new Decimal(toNumber(value)).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toNumber();
}

/**
 * Prisma stores DateTime as `timestamp(3)` without a time zone, holding UTC.
 * Send naive UTC strings so the comparison is not reinterpreted in the
 * session's time zone.
 */
export function toSqlTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}
