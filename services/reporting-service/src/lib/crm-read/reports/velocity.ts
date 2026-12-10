import { money, ratio, toSqlTimestamp, type ReportQuery, type SqlExecutor } from '../execute.js';
import { ownerNameExpr, SqlParams, UTC_NOW } from '../sql-params.js';
import {
  amount,
  num,
  text,
  type SalesReportDefinition,
  type SalesReportParams,
  type SalesReportSection,
} from '../types.js';

/**
 * Pipeline velocity: how long a won deal actually took, and how long the deals
 * still open have been sitting in each stage.
 *
 * Sales cycle is createdAt -> actualCloseDate for deals that closed inside the
 * window. Median and p90 come from Postgres percentile_cont, not from sorting
 * rows in Node, so the numbers do not change when the tenant grows past a page.
 * The CRM stores no stage-change history, so age-in-stage is not derivable; what
 * this reports is age-in-pipeline for the deals currently in each stage.
 */

const SUMMARY_COLUMNS = [
  num('wonDeals', 'Won deals'),
  amount('wonValue', 'Won value'),
  num('avgCycleDays', 'Avg cycle (days)'),
  num('medianCycleDays', 'Median cycle (days)'),
  num('p90CycleDays', 'P90 cycle (days)'),
];

const OWNER_COLUMNS = [
  text('ownerName', 'Owner'),
  num('wonDeals', 'Won deals'),
  amount('wonValue', 'Won value'),
  num('avgCycleDays', 'Avg cycle (days)'),
  num('medianCycleDays', 'Median cycle (days)'),
  num('p90CycleDays', 'P90 cycle (days)'),
];

const AGING_COLUMNS = [
  text('stage', 'Stage'),
  num('stageOrder', 'Stage order'),
  num('openDeals', 'Open deals'),
  amount('pipelineValue', 'Pipeline value'),
  num('avgAgeDays', 'Avg age (days)'),
  num('age0to30', '0-30 days'),
  num('age30to60', '31-60 days'),
  num('age60to90', '61-90 days'),
  num('age90plus', '90+ days'),
];

const CYCLE_DAYS = `EXTRACT(EPOCH FROM (d."actualCloseDate" - d."createdAt")) / 86400.0`;

const CYCLE_AGGREGATES = `COUNT(*)::int AS "wonDeals",
        COALESCE(SUM(d."amount"), 0)::text AS "wonValue",
        COALESCE(AVG(${CYCLE_DAYS}), 0)::text AS "avgCycleDays",
        COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY ${CYCLE_DAYS}), 0)::text AS "medianCycleDays",
        COALESCE(percentile_cont(0.9) WITHIN GROUP (ORDER BY ${CYCLE_DAYS}), 0)::text AS "p90CycleDays"`;

function closedScope(p: SqlParams, params: SalesReportParams): string[] {
  const where = [
    `d."tenantId" = ${p.add(params.tenantId)}::text`,
    `d."status" = 'WON'`,
    'd."deletedAt" IS NULL',
    `d."actualCloseDate" >= ${p.add(toSqlTimestamp(params.from))}::timestamp`,
    `d."actualCloseDate" < ${p.add(toSqlTimestamp(params.to))}::timestamp`,
    'd."actualCloseDate" >= d."createdAt"',
  ];
  if (params.pipelineId) where.push(`d."pipelineId" = ${p.add(params.pipelineId)}::text`);
  if (params.ownerId) where.push(`d."ownerId" = ${p.add(params.ownerId)}::text`);
  return where;
}

function openScope(p: SqlParams, params: SalesReportParams): string[] {
  const where = [`d."tenantId" = ${p.add(params.tenantId)}::text`, `d."status" = 'OPEN'`, 'd."deletedAt" IS NULL'];
  if (params.pipelineId) where.push(`d."pipelineId" = ${p.add(params.pipelineId)}::text`);
  if (params.ownerId) where.push(`d."ownerId" = ${p.add(params.ownerId)}::text`);
  return where;
}

function build(params: SalesReportParams): ReportQuery[] {
  const summaryParams = new SqlParams();
  const summaryWhere = closedScope(summaryParams, params);
  const summary: ReportQuery = {
    name: 'velocity.summary',
    sql: `SELECT ${CYCLE_AGGREGATES}
      FROM "Deal" d
      WHERE ${summaryWhere.join(' AND ')}`,
    params: summaryParams.all,
  };

  const ownerParams = new SqlParams();
  const ownerWhere = closedScope(ownerParams, params);
  const byOwner: ReportQuery = {
    name: 'velocity.by-owner',
    sql: `SELECT d."ownerId" AS "ownerId",
        ${ownerNameExpr('u', 'd."ownerId"')} AS "ownerName",
        ${CYCLE_AGGREGATES}
      FROM "Deal" d
      LEFT JOIN "User" u ON u."id" = d."ownerId" AND u."tenantId" = d."tenantId"
      WHERE ${ownerWhere.join(' AND ')}
      GROUP BY d."ownerId", u."firstName", u."lastName"
      ORDER BY COUNT(*) DESC`,
    params: ownerParams.all,
  };

  const agingParams = new SqlParams();
  const agingWhere = openScope(agingParams, params);
  const stageTenant = agingParams.add(params.tenantId);
  const aging: ReportQuery = {
    name: 'velocity.aging',
    sql: `WITH open_deals AS (
        SELECT d."stageId" AS "stageId",
               d."amount" AS "amount",
               EXTRACT(EPOCH FROM (${UTC_NOW} - d."createdAt")) / 86400.0 AS "ageDays"
        FROM "Deal" d
        WHERE ${agingWhere.join(' AND ')}
      )
      SELECT s."name" AS "stage",
             s."order" AS "stageOrder",
             COUNT(*)::int AS "openDeals",
             COALESCE(SUM(o."amount"), 0)::text AS "pipelineValue",
             COALESCE(AVG(o."ageDays"), 0)::text AS "avgAgeDays",
             COUNT(*) FILTER (WHERE o."ageDays" < 30)::int AS "age0to30",
             COUNT(*) FILTER (WHERE o."ageDays" >= 30 AND o."ageDays" < 60)::int AS "age30to60",
             COUNT(*) FILTER (WHERE o."ageDays" >= 60 AND o."ageDays" < 90)::int AS "age60to90",
             COUNT(*) FILTER (WHERE o."ageDays" >= 90)::int AS "age90plus"
      FROM open_deals o
      JOIN "Stage" s ON s."id" = o."stageId" AND s."tenantId" = ${stageTenant}::text
      GROUP BY s."id", s."name", s."order"
      ORDER BY s."order" ASC`,
    params: agingParams.all,
  };

  return [summary, byOwner, aging];
}

export const velocityReport: SalesReportDefinition = {
  key: 'velocity',
  title: 'Sales velocity and pipeline ageing',
  description:
    'Sales cycle for deals won inside the window (average, median, p90) by owner, plus open deals bucketed by age for every stage.',
  describe() {
    return [
      { key: 'summary', title: 'Summary', columns: SUMMARY_COLUMNS },
      { key: 'byOwner', title: 'By owner', columns: OWNER_COLUMNS },
      { key: 'aging', title: 'Pipeline ageing', columns: AGING_COLUMNS },
    ];
  },
  build,
  async run(exec: SqlExecutor, params: SalesReportParams) {
    const [summaryQuery, ownerQuery, agingQuery] = build(params);
    const summary = await exec(summaryQuery);
    const owners = await exec(ownerQuery);
    const aging = await exec(agingQuery);
    const row = summary.rows[0] ?? {};
    const results = [summary, owners, aging];

    const sections: SalesReportSection[] = [
      {
        key: 'summary',
        title: 'Summary',
        columns: SUMMARY_COLUMNS,
        rows: [
          {
            wonDeals: Number(row.wonDeals ?? 0),
            wonValue: money(row.wonValue),
            avgCycleDays: ratio(row.avgCycleDays),
            medianCycleDays: ratio(row.medianCycleDays),
            p90CycleDays: ratio(row.p90CycleDays),
          },
        ],
      },
      {
        key: 'byOwner',
        title: 'By owner',
        columns: OWNER_COLUMNS,
        rows: owners.rows.map((r) => ({
          ownerId: String(r.ownerId ?? ''),
          ownerName: String(r.ownerName ?? r.ownerId ?? ''),
          wonDeals: Number(r.wonDeals ?? 0),
          wonValue: money(r.wonValue),
          avgCycleDays: ratio(r.avgCycleDays),
          medianCycleDays: ratio(r.medianCycleDays),
          p90CycleDays: ratio(r.p90CycleDays),
        })),
      },
      {
        key: 'aging',
        title: 'Pipeline ageing',
        columns: AGING_COLUMNS,
        rows: aging.rows.map((r) => ({
          stage: String(r.stage ?? ''),
          stageOrder: Number(r.stageOrder ?? 0),
          openDeals: Number(r.openDeals ?? 0),
          pipelineValue: money(r.pipelineValue),
          avgAgeDays: ratio(r.avgAgeDays),
          age0to30: Number(r.age0to30 ?? 0),
          age30to60: Number(r.age30to60 ?? 0),
          age60to90: Number(r.age60to90 ?? 0),
          age90plus: Number(r.age90plus ?? 0),
        })),
      },
    ];

    return {
      sections,
      queries: [summaryQuery, ownerQuery, agingQuery].map((q, i) => ({
        name: q.name,
        durationMs: results[i]?.durationMs ?? 0,
        rowCount: results[i]?.rows.length ?? 0,
      })),
    };
  },
};
