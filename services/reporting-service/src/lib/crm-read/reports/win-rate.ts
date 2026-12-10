import { Decimal } from 'decimal.js';
import { money, toSqlTimestamp, type ReportQuery, type SqlExecutor } from '../execute.js';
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
 * Win rate for deals that closed inside the window, by closing stage and by
 * owner.
 *
 * "Closed" means status WON or LOST and a non-null actualCloseDate inside the
 * window - the column is indexed for exactly this predicate. Closed deals with
 * no close date are reported as a data-quality count rather than being folded
 * into the denominator, because a win rate built on a guess is worse than one
 * that shows its gap.
 */

const SUMMARY_COLUMNS = [
  num('wonDeals', 'Won'),
  num('lostDeals', 'Lost'),
  num('decidedDeals', 'Decided'),
  num('winRatePct', 'Win rate %'),
  amount('wonValue', 'Won value'),
  amount('lostValue', 'Lost value'),
  amount('avgWonDealSize', 'Avg won deal'),
];

const GROUP_COLUMNS = [
  text('group', 'Stage'),
  num('wonDeals', 'Won'),
  num('lostDeals', 'Lost'),
  num('decidedDeals', 'Decided'),
  num('winRatePct', 'Win rate %'),
  amount('wonValue', 'Won value'),
  amount('lostValue', 'Lost value'),
  amount('avgWonDealSize', 'Avg won deal'),
];

const OWNER_COLUMNS = [{ ...GROUP_COLUMNS[0], label: 'Owner' }, ...GROUP_COLUMNS.slice(1)];

const UNDATED_COLUMNS = [num('undatedDeals', 'Closed, no close date'), amount('undatedValue', 'Value')];

function scope(p: SqlParams, params: SalesReportParams, includeWindow: boolean): string[] {
  const where = [
    `d."tenantId" = ${p.add(params.tenantId)}::text`,
    `d."status" IN ('WON', 'LOST')`,
    'd."deletedAt" IS NULL',
  ];
  if (includeWindow) {
    where.push(`d."actualCloseDate" >= ${p.add(toSqlTimestamp(params.from))}::timestamp`);
    where.push(`d."actualCloseDate" < ${p.add(toSqlTimestamp(params.to))}::timestamp`);
  }
  if (params.pipelineId) where.push(`d."pipelineId" = ${p.add(params.pipelineId)}::text`);
  if (params.ownerId) where.push(`d."ownerId" = ${p.add(params.ownerId)}::text`);
  return where;
}

const AGGREGATES = `COUNT(*) FILTER (WHERE d."status" = 'WON')::int AS "wonDeals",
        COUNT(*) FILTER (WHERE d."status" = 'LOST')::int AS "lostDeals",
        COALESCE(SUM(d."amount") FILTER (WHERE d."status" = 'WON'), 0)::text AS "wonValue",
        COALESCE(SUM(d."amount") FILTER (WHERE d."status" = 'LOST'), 0)::text AS "lostValue",
        COALESCE(AVG(d."amount") FILTER (WHERE d."status" = 'WON'), 0)::text AS "avgWonDealSize"`;

function winRatePct(won: number, lost: number): number {
  const decided = won + lost;
  if (decided === 0) return 0;
  return new Decimal(won).mul(100).div(decided).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toNumber();
}

function build(params: SalesReportParams): ReportQuery[] {
  const summaryParams = new SqlParams();
  const summaryWhere = scope(summaryParams, params, true);
  const summary: ReportQuery = {
    name: 'win-rate.summary',
    sql: `SELECT ${AGGREGATES}
      FROM "Deal" d
      WHERE ${summaryWhere.join(' AND ')}`,
    params: summaryParams.all,
  };

  const stageParams = new SqlParams();
  const stageWhere = scope(stageParams, params, true);
  const byStage: ReportQuery = {
    name: 'win-rate.by-stage',
    sql: `SELECT s."name" AS "group", s."order" AS "stageOrder", ${AGGREGATES}
      FROM "Deal" d
      JOIN "Stage" s ON s."id" = d."stageId" AND s."tenantId" = d."tenantId"
      WHERE ${stageWhere.join(' AND ')}
      GROUP BY s."id", s."name", s."order"
      ORDER BY s."order" ASC`,
    params: stageParams.all,
  };

  const ownerParams = new SqlParams();
  const ownerWhere = scope(ownerParams, params, true);
  const byOwner: ReportQuery = {
    name: 'win-rate.by-owner',
    sql: `SELECT d."ownerId" AS "ownerId",
        ${ownerNameExpr('u', 'd."ownerId"')} AS "group",
        ${AGGREGATES}
      FROM "Deal" d
      LEFT JOIN "User" u ON u."id" = d."ownerId" AND u."tenantId" = d."tenantId"
      WHERE ${ownerWhere.join(' AND ')}
      GROUP BY d."ownerId", u."firstName", u."lastName"
      ORDER BY COUNT(*) DESC`,
    params: ownerParams.all,
  };

  const undatedParams = new SqlParams();
  const undatedWhere = scope(undatedParams, params, false);
  undatedWhere.push('d."actualCloseDate" IS NULL');
  const undated: ReportQuery = {
    name: 'win-rate.undated',
    sql: `SELECT COUNT(*)::int AS "undatedDeals",
        COALESCE(SUM(d."amount"), 0)::text AS "undatedValue"
      FROM "Deal" d
      WHERE ${undatedWhere.join(' AND ')}`,
    params: undatedParams.all,
  };

  return [summary, byStage, byOwner, undated];
}

function groupRow(row: Record<string, unknown>) {
  const won = Number(row.wonDeals ?? 0);
  const lost = Number(row.lostDeals ?? 0);
  return {
    group: String(row.group ?? ''),
    wonDeals: won,
    lostDeals: lost,
    decidedDeals: won + lost,
    winRatePct: winRatePct(won, lost),
    wonValue: money(row.wonValue),
    lostValue: money(row.lostValue),
    avgWonDealSize: money(row.avgWonDealSize),
  };
}

export const winRateReport: SalesReportDefinition = {
  key: 'win-rate',
  title: 'Win rate by stage and owner',
  description:
    'Deals that closed inside the window: win rate, won and lost value, by closing stage and by owner. Closed deals with no close date are reported separately.',
  describe() {
    return [
      { key: 'summary', title: 'Summary', columns: SUMMARY_COLUMNS },
      { key: 'byStage', title: 'By stage', columns: GROUP_COLUMNS },
      { key: 'byOwner', title: 'By owner', columns: OWNER_COLUMNS },
      { key: 'dataQuality', title: 'Data quality', columns: UNDATED_COLUMNS },
    ];
  },
  build,
  async run(exec: SqlExecutor, params: SalesReportParams) {
    const [summaryQuery, stageQuery, ownerQuery, undatedQuery] = build(params);
    const summary = await exec(summaryQuery);
    const stages = await exec(stageQuery);
    const owners = await exec(ownerQuery);
    const undated = await exec(undatedQuery);

    const row = summary.rows[0] ?? {};
    const won = Number(row.wonDeals ?? 0);
    const lost = Number(row.lostDeals ?? 0);
    const undatedRow = undated.rows[0] ?? {};
    const results = [summary, stages, owners, undated];

    const sections: SalesReportSection[] = [
      {
        key: 'summary',
        title: 'Summary',
        columns: SUMMARY_COLUMNS,
        rows: [
          {
            wonDeals: won,
            lostDeals: lost,
            decidedDeals: won + lost,
            winRatePct: winRatePct(won, lost),
            wonValue: money(row.wonValue),
            lostValue: money(row.lostValue),
            avgWonDealSize: money(row.avgWonDealSize),
          },
        ],
      },
      { key: 'byStage', title: 'By stage', columns: GROUP_COLUMNS, rows: stages.rows.map(groupRow) },
      { key: 'byOwner', title: 'By owner', columns: OWNER_COLUMNS, rows: owners.rows.map(groupRow) },
      {
        key: 'dataQuality',
        title: 'Data quality',
        columns: UNDATED_COLUMNS,
        rows: [
          {
            undatedDeals: Number(undatedRow.undatedDeals ?? 0),
            undatedValue: money(undatedRow.undatedValue),
          },
        ],
      },
    ];

    return {
      sections,
      queries: [summaryQuery, stageQuery, ownerQuery, undatedQuery].map((q, i) => ({
        name: q.name,
        durationMs: results[i]?.durationMs ?? 0,
        rowCount: results[i]?.rows.length ?? 0,
      })),
    };
  },
};
