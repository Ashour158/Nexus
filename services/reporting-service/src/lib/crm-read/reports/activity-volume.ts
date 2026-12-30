import { Decimal } from 'decimal.js';
import { toSqlTimestamp, type ReportQuery, type SqlExecutor } from '../execute.js';
import { ownerNameExpr, SqlParams } from '../sql-params.js';
import {
  num,
  text,
  type SalesReportDefinition,
  type SalesReportParams,
  type SalesReportSection,
} from '../types.js';

/**
 * Activity volume: what the team actually logged, by week and by rep.
 *
 * Counted on Activity.createdAt (when the activity was logged), not dueDate, so
 * a rep planning a hundred future tasks does not inflate this month's volume.
 * date_trunc('week') buckets on Postgres, which keeps the grouping in the
 * database instead of in the caller.
 */

const WEEK_COLUMNS = [
  text('week', 'Week starting'),
  text('type', 'Type'),
  num('total', 'Logged'),
  num('completed', 'Completed'),
  num('planned', 'Planned'),
  num('cancelled', 'Cancelled'),
];

const OWNER_COLUMNS = [
  text('ownerName', 'Owner'),
  num('total', 'Logged'),
  num('completed', 'Completed'),
  num('calls', 'Calls'),
  num('emails', 'Emails'),
  num('meetings', 'Meetings'),
  num('dealsTouched', 'Deals touched'),
];

const SUMMARY_COLUMNS = [
  num('total', 'Logged'),
  num('completed', 'Completed'),
  num('completionRatePct', 'Completion rate %'),
  num('activeReps', 'Reps active'),
  num('dealsTouched', 'Deals touched'),
];

function scope(p: SqlParams, params: SalesReportParams): string[] {
  const where = [
    `a."tenantId" = ${p.add(params.tenantId)}::text`,
    'a."deletedAt" IS NULL',
    `a."createdAt" >= ${p.add(toSqlTimestamp(params.from))}::timestamp`,
    `a."createdAt" < ${p.add(toSqlTimestamp(params.to))}::timestamp`,
  ];
  if (params.ownerId) where.push(`a."ownerId" = ${p.add(params.ownerId)}::text`);
  return where;
}

function build(params: SalesReportParams): ReportQuery[] {
  const weekParams = new SqlParams();
  const weekWhere = scope(weekParams, params);
  const byWeek: ReportQuery = {
    name: 'activity-volume.by-week',
    sql: `SELECT to_char(date_trunc('week', a."createdAt"), 'YYYY-MM-DD') AS "week",
        a."type"::text AS "type",
        COUNT(*)::int AS "total",
        COUNT(*) FILTER (WHERE a."status" = 'COMPLETED')::int AS "completed",
        COUNT(*) FILTER (WHERE a."status" = 'PLANNED')::int AS "planned",
        COUNT(*) FILTER (WHERE a."status" = 'CANCELLED')::int AS "cancelled"
      FROM "Activity" a
      WHERE ${weekWhere.join(' AND ')}
      GROUP BY 1, 2
      ORDER BY 1 ASC, 2 ASC`,
    params: weekParams.all,
  };

  const ownerParams = new SqlParams();
  const ownerWhere = scope(ownerParams, params);
  const byOwner: ReportQuery = {
    name: 'activity-volume.by-owner',
    // Aggregate the narrow activity rows first. Joining user names before
    // COUNT(DISTINCT) widened the sort and spilled to disk on large teams.
    sql: `WITH counts AS (
        SELECT a."tenantId", a."ownerId",
          COUNT(*)::int AS "total",
          COUNT(*) FILTER (WHERE a."status" = 'COMPLETED')::int AS "completed",
          COUNT(*) FILTER (WHERE a."type" = 'CALL')::int AS "calls",
          COUNT(*) FILTER (WHERE a."type" = 'EMAIL')::int AS "emails",
          COUNT(*) FILTER (WHERE a."type" = 'MEETING')::int AS "meetings",
          COUNT(DISTINCT a."dealId")::int AS "dealsTouched"
        FROM "Activity" a
        WHERE ${ownerWhere.join(' AND ')}
        GROUP BY a."tenantId", a."ownerId"
      )
      SELECT c."ownerId", ${ownerNameExpr('u', 'c."ownerId"')} AS "ownerName",
        c."total", c."completed", c."calls", c."emails", c."meetings", c."dealsTouched"
      FROM counts c
      LEFT JOIN "User" u ON u."id" = c."ownerId" AND u."tenantId" = c."tenantId"
      ORDER BY c."total" DESC, c."ownerId"`,
    params: ownerParams.all,
  };

  const summaryParams = new SqlParams();
  const summaryWhere = scope(summaryParams, params);
  const summary: ReportQuery = {
    name: 'activity-volume.summary',
    sql: `SELECT COUNT(*)::int AS "total",
        COUNT(*) FILTER (WHERE a."status" = 'COMPLETED')::int AS "completed",
        COUNT(DISTINCT a."ownerId")::int AS "activeReps",
        COUNT(DISTINCT a."dealId")::int AS "dealsTouched"
      FROM "Activity" a
      WHERE ${summaryWhere.join(' AND ')}`,
    params: summaryParams.all,
  };

  return [byWeek, byOwner, summary];
}

export const activityVolumeReport: SalesReportDefinition = {
  key: 'activity-volume',
  title: 'Activity volume',
  description:
    'Activities logged inside the window, by ISO week and type, and by rep with the number of deals they touched.',
  describe() {
    return [
      { key: 'byWeek', title: 'By week and type', columns: WEEK_COLUMNS },
      { key: 'byOwner', title: 'By rep', columns: OWNER_COLUMNS },
      { key: 'summary', title: 'Summary', columns: SUMMARY_COLUMNS },
    ];
  },
  build,
  async run(exec: SqlExecutor, params: SalesReportParams) {
    const [weekQuery, ownerQuery, summaryQuery] = build(params);
    const weeks = await exec(weekQuery);
    const owners = await exec(ownerQuery);
    const summary = await exec(summaryQuery);
    const row = summary.rows[0] ?? {};
    const total = Number(row.total ?? 0);
    const completed = Number(row.completed ?? 0);
    const results = [weeks, owners, summary];

    const sections: SalesReportSection[] = [
      {
        key: 'byWeek',
        title: 'By week and type',
        columns: WEEK_COLUMNS,
        rows: weeks.rows.map((r) => ({
          week: String(r.week ?? ''),
          type: String(r.type ?? ''),
          total: Number(r.total ?? 0),
          completed: Number(r.completed ?? 0),
          planned: Number(r.planned ?? 0),
          cancelled: Number(r.cancelled ?? 0),
        })),
      },
      {
        key: 'byOwner',
        title: 'By rep',
        columns: OWNER_COLUMNS,
        rows: owners.rows.map((r) => ({
          ownerId: String(r.ownerId ?? ''),
          ownerName: String(r.ownerName ?? r.ownerId ?? ''),
          total: Number(r.total ?? 0),
          completed: Number(r.completed ?? 0),
          calls: Number(r.calls ?? 0),
          emails: Number(r.emails ?? 0),
          meetings: Number(r.meetings ?? 0),
          dealsTouched: Number(r.dealsTouched ?? 0),
        })),
      },
      {
        key: 'summary',
        title: 'Summary',
        columns: SUMMARY_COLUMNS,
        rows: [
          {
            total,
            completed,
            completionRatePct:
              total > 0
                ? new Decimal(completed).mul(100).div(total).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toNumber()
                : 0,
            activeReps: Number(row.activeReps ?? 0),
            dealsTouched: Number(row.dealsTouched ?? 0),
          },
        ],
      },
    ];

    return {
      sections,
      queries: [weekQuery, ownerQuery, summaryQuery].map((q, i) => ({
        name: q.name,
        durationMs: results[i]?.durationMs ?? 0,
        rowCount: results[i]?.rows.length ?? 0,
      })),
    };
  },
};

