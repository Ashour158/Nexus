import type { SqlParams } from './sql-params.js';
import type { SalesReportParams } from './types.js';

/** Canonical weighted-revenue rule shared with crm-service effectiveProbability():
 *  stage probability wins when present, else deal probability, else 0 (explicit 0% stays 0). */
export const WEIGHTED = `SUM(d."amount" * LEAST(100, GREATEST(0, COALESCE(s."probability", d."probability", 0))) / 100.0)`;

export function forecastScope(p: SqlParams, params: SalesReportParams): string[] {
  const where = [
    `d."tenantId" = ${p.add(params.tenantId)}::text`, `d."status" = 'OPEN'`, 'd."deletedAt" IS NULL',
    `d."forecastCategory" IN ('PIPELINE', 'BEST_CASE', 'COMMIT')`,
  ];
  if (params.pipelineId) where.push(`d."pipelineId" = ${p.add(params.pipelineId)}::text`);
  if (params.ownerId) where.push(`d."ownerId" = ${p.add(params.ownerId)}::text`);
  return where;
}
