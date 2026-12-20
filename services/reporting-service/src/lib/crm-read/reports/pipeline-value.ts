import { money, ratio, type ReportQuery, type SqlExecutor } from '../execute.js';
import { ownerNameExpr, SqlParams } from '../sql-params.js';
import {
  amount,
  num,
  text,
  type SalesReportDefinition,
  type SalesReportParams,
  type SalesReportSection,
} from '../types.js';

/**
 * Open pipeline value, weighted by stage probability, plus how long each stage
 * has been carrying it.
 *
 * Reads "Deal" joined to "Stage" and "Pipeline" on the CRM replica. Closed
 * deals (WON/LOST) and soft-deleted rows are excluded, so this is pipeline, not
 * revenue — the two never mix in a response.
 */

const SUMMARY_COLUMNS = [
  num('openDeals', 'Open deals'),
  amount('pipelineValue', 'Pipeline value'),
  amount('weightedValue', 'Weighted pipeline'),
  amount('avgDealSize', 'Avg deal size'),
  num('avgAgeDays', 'Avg age (days)'),
  num('rottenDeals', 'Deals past stage SLA'),
];

const STAGE_COLUMNS = [
  text('pipeline', 'Pipeline'),
  text('stage', 'Stage'),
  num('stageOrder', 'Stage order'),
  num('openDeals', 'Open deals'),
  amount('pipelineValue', 'Pipeline value'),
  amount('weightedValue', 'Weighted pipeline'),
  amount('avgDealSize', 'Avg deal size'),
  num('avgAgeDays', 'Avg age (days)'),
  num('rottenDeals', 'Deals past stage SLA'),
];

const OWNER_COLUMNS = [
  text('ownerName', 'Owner'),
  num('openDeals', 'Open deals'),
  amount('pipelineValue', 'Pipeline value'),
  amount('weightedValue', 'Weighted pipeline'),
  num('avgAgeDays', 'Avg age (days)'),
];

function filters(p: SqlParams, params: SalesReportParams): string[] {
  const where = [`d."tenantId" = ${p.add(params.tenantId)}::text`, `d."status" = 'OPEN'`, 'd."deletedAt" IS NULL'];
  if (params.pipelineId) where.push(`d."pipelineId" = ${p.add(params.pipelineId)}::text`);
  if (params.ownerId) where.push(`d."ownerId" = ${p.add(params.ownerId)}::text`);
  return where;
}

const FROM_STAGE = `FROM "Deal" d
  JOIN "Stage" s ON s."id" = d."stageId" AND s."tenantId" = d."tenantId"`;

const AGE_DAYS = `COALESCE(AVG(EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - d."createdAt")) / 86400.0), 0)::text`;
const ROTTEN = `COUNT(*) FILTER (WHERE d."createdAt" < (now() AT TIME ZONE 'UTC') - make_interval(days => s."rottenDays"))::int`;
/** Canonical weighted-revenue rule shared with crm-service effectiveProbability():
 *  stage probability wins when present, else deal probability, else 0 (explicit 0% stays 0). */
const WEIGHTED = `SUM(d."amount" * LEAST(100, GREATEST(0, COALESCE(s."probability", d."probability", 0))) / 100.0)`;

function build(params: SalesReportParams): ReportQuery[] {
  const summaryParams = new SqlParams();
  const summaryWhere = filters(summaryParams, params);
  const summary: ReportQuery = {
    name: 'pipeline-value.summary',
    sql: `SELECT
        COUNT(*)::int AS "openDeals",
        COALESCE(SUM(d."amount"), 0)::text AS "pipelineValue",
        COALESCE(${WEIGHTED}, 0)::text AS "weightedValue",
        COALESCE(AVG(d."amount"), 0)::text AS "avgDealSize",
        ${AGE_DAYS} AS "avgAgeDays",
        ${ROTTEN} AS "rottenDeals"
      ${FROM_STAGE}
      WHERE ${summaryWhere.join(' AND ')}`,
    params: summaryParams.all,
  };

  const stageParams = new SqlParams();
  const stageWhere = filters(stageParams, params);
  const byStage: ReportQuery = {
    name: 'pipeline-value.by-stage',
    sql: `SELECT
        p."name" AS "pipeline",
        s."name" AS "stage",
        s."order" AS "stageOrder",
        COUNT(*)::int AS "openDeals",
        COALESCE(SUM(d."amount"), 0)::text AS "pipelineValue",
        COALESCE(${WEIGHTED}, 0)::text AS "weightedValue",
        COALESCE(AVG(d."amount"), 0)::text AS "avgDealSize",
        ${AGE_DAYS} AS "avgAgeDays",
        ${ROTTEN} AS "rottenDeals"
      ${FROM_STAGE}
      JOIN "Pipeline" p ON p."id" = d."pipelineId" AND p."tenantId" = d."tenantId"
      WHERE ${stageWhere.join(' AND ')}
      GROUP BY p."name", s."id", s."name", s."order"
      ORDER BY p."name" ASC, s."order" ASC`,
    params: stageParams.all,
  };

  const ownerParams = new SqlParams();
  const ownerWhere = filters(ownerParams, params);
  const byOwner: ReportQuery = {
    name: 'pipeline-value.by-owner',
    sql: `SELECT
        d."ownerId" AS "ownerId",
        ${ownerNameExpr('u', 'd."ownerId"')} AS "ownerName",
        COUNT(*)::int AS "openDeals",
        COALESCE(SUM(d."amount"), 0)::text AS "pipelineValue",
        COALESCE(${WEIGHTED}, 0)::text AS "weightedValue",
        ${AGE_DAYS} AS "avgAgeDays"
      ${FROM_STAGE}
      LEFT JOIN "User" u ON u."id" = d."ownerId" AND u."tenantId" = d."tenantId"
      WHERE ${ownerWhere.join(' AND ')}
      GROUP BY d."ownerId", u."firstName", u."lastName"
      ORDER BY COALESCE(SUM(d."amount"), 0) DESC`,
    params: ownerParams.all,
  };

  return [summary, byStage, byOwner];
}

export const pipelineValueReport: SalesReportDefinition = {
  key: 'pipeline-value',
  title: 'Pipeline value and coverage',
  description:
    'Open pipeline by stage and owner, weighted by stage probability, with average deal age and deals past their stage SLA.',
  describe() {
    return [
      { key: 'summary', title: 'Summary', columns: SUMMARY_COLUMNS },
      { key: 'byStage', title: 'By stage', columns: STAGE_COLUMNS },
      { key: 'byOwner', title: 'By owner', columns: OWNER_COLUMNS },
    ];
  },
  build,
  async run(exec: SqlExecutor, params: SalesReportParams) {
    const [summaryQuery, stageQuery, ownerQuery] = build(params);
    const summary = await exec(summaryQuery);
    const stages = await exec(stageQuery);
    const owners = await exec(ownerQuery);

    const summaryRow = summary.rows[0] ?? {};
    const sections: SalesReportSection[] = [
      {
        key: 'summary',
        title: 'Summary',
        columns: SUMMARY_COLUMNS,
        rows: [
          {
            openDeals: Number(summaryRow.openDeals ?? 0),
            pipelineValue: money(summaryRow.pipelineValue),
            weightedValue: money(summaryRow.weightedValue),
            avgDealSize: money(summaryRow.avgDealSize),
            avgAgeDays: ratio(summaryRow.avgAgeDays),
            rottenDeals: Number(summaryRow.rottenDeals ?? 0),
          },
        ],
      },
      {
        key: 'byStage',
        title: 'By stage',
        columns: STAGE_COLUMNS,
        rows: stages.rows.map((row) => ({
          pipeline: String(row.pipeline ?? ''),
          stage: String(row.stage ?? ''),
          stageOrder: Number(row.stageOrder ?? 0),
          openDeals: Number(row.openDeals ?? 0),
          pipelineValue: money(row.pipelineValue),
          weightedValue: money(row.weightedValue),
          avgDealSize: money(row.avgDealSize),
          avgAgeDays: ratio(row.avgAgeDays),
          rottenDeals: Number(row.rottenDeals ?? 0),
        })),
      },
      {
        key: 'byOwner',
        title: 'By owner',
        columns: OWNER_COLUMNS,
        rows: owners.rows.map((row) => ({
          ownerId: String(row.ownerId ?? ''),
          ownerName: String(row.ownerName ?? row.ownerId ?? ''),
          openDeals: Number(row.openDeals ?? 0),
          pipelineValue: money(row.pipelineValue),
          weightedValue: money(row.weightedValue),
          avgAgeDays: ratio(row.avgAgeDays),
        })),
      },
    ];

    return {
      sections,
      queries: [summaryQuery, stageQuery, ownerQuery].map((q, i) => ({
        name: q.name,
        durationMs: [summary, stages, owners][i]?.durationMs ?? 0,
        rowCount: [summary, stages, owners][i]?.rows.length ?? 0,
      })),
    };
  },
};
