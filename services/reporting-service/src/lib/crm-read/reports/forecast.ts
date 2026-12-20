import { forecastScope, WEIGHTED } from '../forecast-scope.js';
import { Decimal } from 'decimal.js';
import { money, ratio, toSqlTimestamp, type ReportQuery, type SqlExecutor } from '../execute.js';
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
 * Forecast: what the open pipeline is expected to close inside the window, and
 * what actually closed, month by month.
 *
 * Weighted value is amount * probability / 100, computed in Postgres over the
 * numeric column (never float in Node). Commit and best case come from the
 * deal's own forecastCategory, so a rep's submission is what the rollup shows -
 * this report never re-categorises a deal on the rep's behalf.
 */

const SUMMARY_COLUMNS = [
  num('openDeals', 'Open deals'),
  amount('totalValue', 'Open value'),
  amount('weightedValue', 'Weighted'),
  amount('commitValue', 'Commit'),
  amount('bestCaseValue', 'Best case'),
  amount('pipelineValue', 'Pipeline category'),
];

const UNSCHEDULED = { key: 'unscheduled', title: 'Unscheduled', columns: SUMMARY_COLUMNS.slice(0, 3) };

const MONTH_COLUMNS = [
  text('month', 'Month'),
  text('category', 'Forecast category'),
  num('dealCount', 'Deals'),
  amount('totalValue', 'Value'),
  amount('weightedValue', 'Weighted'),
];

const ACTUAL_COLUMNS = [text('month', 'Month'), num('wonDeals', 'Won deals'), amount('wonValue', 'Won value')];

const COVERAGE_COLUMNS = [
  text('month', 'Month'),
  amount('weightedForecast', 'Weighted forecast'),
  amount('wonActual', 'Won actual'),
  num('coveragePct', 'Coverage %'),
];

const OWNER_COLUMNS = [
  text('ownerName', 'Owner'),
  num('openDeals', 'Open deals'),
  amount('totalValue', 'Open value'),
  amount('weightedValue', 'Weighted'),
  amount('commitValue', 'Commit'),
  amount('bestCaseValue', 'Best case'),
];

const FROM_DEAL_STAGE = `FROM "Deal" d
      LEFT JOIN "Stage" s ON s."id" = d."stageId" AND s."tenantId" = d."tenantId"`;
const CATEGORY_SUM = (category: string) =>
  `COALESCE(SUM(d."amount") FILTER (WHERE d."forecastCategory" = '${category}'), 0)::text`;

function openScope(p: SqlParams, params: SalesReportParams): string[] {
  return [
    ...forecastScope(p, params),
    `d."expectedCloseDate" >= ${p.add(toSqlTimestamp(params.from))}::timestamp`,
    `d."expectedCloseDate" < ${p.add(toSqlTimestamp(params.to))}::timestamp`,
  ];
}

function build(params: SalesReportParams): ReportQuery[] {
  const summaryParams = new SqlParams();
  const summaryWhere = openScope(summaryParams, params);
  const summary: ReportQuery = {
    name: 'forecast.summary',
    sql: `SELECT COUNT(*)::int AS "openDeals",
        COALESCE(SUM(d."amount"), 0)::text AS "totalValue",
        COALESCE(${WEIGHTED}, 0)::text AS "weightedValue",
        ${CATEGORY_SUM('COMMIT')} AS "commitValue",
        ${CATEGORY_SUM('BEST_CASE')} AS "bestCaseValue",
        ${CATEGORY_SUM('PIPELINE')} AS "pipelineValue"
      ${FROM_DEAL_STAGE}
      WHERE ${summaryWhere.join(' AND ')}`,
    params: summaryParams.all,
  };

  const monthParams = new SqlParams();
  const monthWhere = openScope(monthParams, params);
  const byMonth: ReportQuery = {
    name: 'forecast.by-month',
    sql: `SELECT to_char(date_trunc('month', d."expectedCloseDate"), 'YYYY-MM') AS "month",
        d."forecastCategory"::text AS "category",
        COUNT(*)::int AS "dealCount",
        COALESCE(SUM(d."amount"), 0)::text AS "totalValue",
        COALESCE(${WEIGHTED}, 0)::text AS "weightedValue"
      ${FROM_DEAL_STAGE}
      WHERE ${monthWhere.join(' AND ')}
      GROUP BY 1, 2
      ORDER BY 1 ASC, 2 ASC`,
    params: monthParams.all,
  };

  const actualParams = new SqlParams();
  const actualWhere = [
    `d."tenantId" = ${actualParams.add(params.tenantId)}::text`,
    `d."status" = 'WON'`,
    'd."deletedAt" IS NULL',
    `d."actualCloseDate" >= ${actualParams.add(toSqlTimestamp(params.from))}::timestamp`,
    `d."actualCloseDate" < ${actualParams.add(toSqlTimestamp(params.to))}::timestamp`,
  ];
  if (params.pipelineId) actualWhere.push(`d."pipelineId" = ${actualParams.add(params.pipelineId)}::text`);
  if (params.ownerId) actualWhere.push(`d."ownerId" = ${actualParams.add(params.ownerId)}::text`);
  const actualByMonth: ReportQuery = {
    name: 'forecast.actual-by-month',
    sql: `SELECT to_char(date_trunc('month', d."actualCloseDate"), 'YYYY-MM') AS "month",
        COUNT(*)::int AS "wonDeals",
        COALESCE(SUM(d."amount"), 0)::text AS "wonValue"
      FROM "Deal" d
      WHERE ${actualWhere.join(' AND ')}
      GROUP BY 1
      ORDER BY 1 ASC`,
    params: actualParams.all,
  };

  const ownerParams = new SqlParams();
  const ownerWhere = openScope(ownerParams, params);
  const byOwner: ReportQuery = {
    name: 'forecast.by-owner',
    sql: `SELECT d."ownerId" AS "ownerId",
        ${ownerNameExpr('u', 'd."ownerId"')} AS "ownerName",
        COUNT(*)::int AS "openDeals",
        COALESCE(SUM(d."amount"), 0)::text AS "totalValue",
        COALESCE(${WEIGHTED}, 0)::text AS "weightedValue",
        ${CATEGORY_SUM('COMMIT')} AS "commitValue",
        ${CATEGORY_SUM('BEST_CASE')} AS "bestCaseValue"
      ${FROM_DEAL_STAGE}
      LEFT JOIN "User" u ON u."id" = d."ownerId" AND u."tenantId" = d."tenantId"
      WHERE ${ownerWhere.join(' AND ')}
      GROUP BY d."ownerId", u."firstName", u."lastName"
      ORDER BY ${WEIGHTED} DESC`,
    params: ownerParams.all,
  };

  // No invented close month. This group is outside the dated totals and coverage.
  const unscheduledParams = new SqlParams();
  const unscheduledWhere = forecastScope(unscheduledParams, params);
  const unscheduled: ReportQuery = {
    name: 'forecast.unscheduled',
    sql: `SELECT COUNT(*)::int AS "openDeals",
        COALESCE(SUM(d."amount"), 0)::text AS "totalValue",
        COALESCE(${WEIGHTED}, 0)::text AS "weightedValue"
      ${FROM_DEAL_STAGE}
      WHERE ${unscheduledWhere.join(' AND ')} AND d."expectedCloseDate" IS NULL`,
    params: unscheduledParams.all,
  };

  return [summary, byMonth, actualByMonth, byOwner, unscheduled];
}

export const forecastReport: SalesReportDefinition = {
  key: 'forecast',
  title: 'Forecast',
  description:
    'Expected close inside the window: open value by forecast category and owner, weighted by probability, with the actual won value per month for comparison.',
  describe() {
    return [
      { key: 'summary', title: 'Summary', columns: SUMMARY_COLUMNS },
      { key: 'byMonth', title: 'By month and category', columns: MONTH_COLUMNS },
      { key: 'actualByMonth', title: 'Won by month', columns: ACTUAL_COLUMNS },
      { key: 'coverage', title: 'Forecast coverage', columns: COVERAGE_COLUMNS },
      { key: 'byOwner', title: 'By owner', columns: OWNER_COLUMNS },
      UNSCHEDULED,
    ];
  },
  build,
  async run(exec: SqlExecutor, params: SalesReportParams) {
    const queries = build(params);
    const [summaryQuery, monthQuery, actualQuery, ownerQuery, unscheduledQuery] = queries;
    const summary = await exec(summaryQuery);
    const months = await exec(monthQuery);
    const actuals = await exec(actualQuery);
    const owners = await exec(ownerQuery);
    const row = summary.rows[0] ?? {};
    const unscheduled = await exec(unscheduledQuery);
    const results = [summary, months, actuals, owners, unscheduled];

    const weightedByMonth = new Map<string, Decimal>();
    for (const r of months.rows) {
      const month = String(r.month ?? '');
      const weighted = new Decimal(String(r.weightedValue ?? '0'));
      weightedByMonth.set(month, (weightedByMonth.get(month) ?? new Decimal(0)).plus(weighted));
    }
    const wonByMonth = new Map<string, Decimal>();
    for (const r of actuals.rows) {
      wonByMonth.set(String(r.month ?? ''), new Decimal(String(r.wonValue ?? '0')));
    }
    const allMonths = [...new Set([...weightedByMonth.keys(), ...wonByMonth.keys()])].sort();

    const sections: SalesReportSection[] = [
      {
        key: 'summary',
        title: 'Summary',
        columns: SUMMARY_COLUMNS,
        rows: [
          {
            openDeals: Number(row.openDeals ?? 0),
            totalValue: money(row.totalValue),
            weightedValue: money(row.weightedValue),
            commitValue: money(row.commitValue),
            bestCaseValue: money(row.bestCaseValue),
            pipelineValue: money(row.pipelineValue),
          },
        ],
      },
      {
        key: 'byMonth',
        title: 'By month and category',
        columns: MONTH_COLUMNS,
        rows: months.rows.map((r) => ({
          month: String(r.month ?? ''),
          category: String(r.category ?? ''),
          dealCount: Number(r.dealCount ?? 0),
          totalValue: money(r.totalValue),
          weightedValue: money(r.weightedValue),
        })),
      },
      {
        key: 'actualByMonth',
        title: 'Won by month',
        columns: ACTUAL_COLUMNS,
        rows: actuals.rows.map((r) => ({
          month: String(r.month ?? ''),
          wonDeals: Number(r.wonDeals ?? 0),
          wonValue: money(r.wonValue),
        })),
      },
      {
        key: 'coverage',
        title: 'Forecast coverage',
        columns: COVERAGE_COLUMNS,
        rows: allMonths.map((month) => {
          const forecastValue = weightedByMonth.get(month) ?? new Decimal(0);
          const won = wonByMonth.get(month) ?? new Decimal(0);
          return {
            month,
            weightedForecast: money(forecastValue.toFixed(2)),
            wonActual: money(won.toFixed(2)),
            coveragePct:
              won.isZero() ? 0 : ratio(forecastValue.div(won).mul(100).toFixed(2)),
          };
        }),
      },
      {
        key: 'byOwner',
        title: 'By owner',
        columns: OWNER_COLUMNS,
        rows: owners.rows.map((r) => ({
          ownerId: String(r.ownerId ?? ''),
          ownerName: String(r.ownerName ?? r.ownerId ?? ''),
          openDeals: Number(r.openDeals ?? 0),
          totalValue: money(r.totalValue),
          weightedValue: money(r.weightedValue),
          commitValue: money(r.commitValue),
          bestCaseValue: money(r.bestCaseValue),
        })),
      },
      {
        ...UNSCHEDULED,
        rows: unscheduled.rows.map(r => ({
          openDeals: Number(r.openDeals ?? 0),
          totalValue: money(r.totalValue),
          weightedValue: money(r.weightedValue),
        })),
      },
    ];

    return {
      sections,
      queries: queries.map((q, i) => ({
        name: q.name,
        durationMs: results[i]?.durationMs ?? 0,
        rowCount: results[i]?.rows.length ?? 0,
      })),
    };
  },
};
