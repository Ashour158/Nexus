import type { ReportQuery, ReportQueryResult, SqlExecutor } from '../execute.js';

export interface CannedResponse {
  /** Matched against the query name first, then the SQL text. */
  match: RegExp;
  rows: Array<Record<string, unknown>>;
}

/** An executor that answers by query name (or SQL text) instead of hitting a DB. */
export function cannedExecutor(responses: CannedResponse[]): SqlExecutor & {
  calls: ReportQuery[];
} {
  const calls: ReportQuery[] = [];
  const exec = async <T extends Record<string, unknown>>(
    query: ReportQuery
  ): Promise<ReportQueryResult<T>> => {
    calls.push(query);
    const hit =
      responses.find((r) => r.match.test(query.name)) ?? responses.find((r) => r.match.test(query.sql));
    return { rows: (hit?.rows ?? []) as T[], durationMs: 0.5 };
  };
  return Object.assign(exec, { calls });
}

export const emptyExecutor = (): SqlExecutor & { calls: ReportQuery[] } => cannedExecutor([]);
