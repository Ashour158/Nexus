import { resolveAudience, type Actor } from './report-audience.js';
import cronParser from 'cron-parser';
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { ReportingPrisma } from '../prisma.js';
import { executeReport, exportToCsv, type ReportObjectType } from './report-engine.js';
import { toCsv } from './bi-export.js';
import { executeReport as executeDefinitionReport, type QuerySpec } from '../services/executor.service.js';

const CHECK_INTERVAL_MS = 60 * 1000;
const BATCH = 20;
/** Scheduled runs are background work, so they tolerate a slower query than a UI read. */
const SCHEDULE_QUERY_TIMEOUT_MS = 15000;

/**
 * Compute the next fire time for a standard 5-field cron expression
 * (minute hour day-of-month month day-of-week), honoring steps (`*​/5`),
 * ranges (`1-5`), lists (`1,15`), day-of-month and month — via `cron-parser`.
 *
 * On an unparseable expression we fail safe to "one day later" so a bad cron can
 * never wedge the runner or produce an immediate hot-loop.
 */
export function computeNextRun(cronExpr: string, from: Date): Date {
  try {
    const it = cronParser.parseExpression(cronExpr, { currentDate: from });
    return it.next().toDate();
  } catch {
    const fallback = new Date(from);
    fallback.setDate(fallback.getDate() + 1);
    return fallback;
  }
}

/**
 * Whether `computeNextRun` can actually honor this expression.
 *
 * Worth checking at CREATE time: computeNextRun deliberately fails safe to
 * "tomorrow" on a bad cron, which keeps the runner healthy but means a typo
 * turns into a subscription that quietly fires at the wrong time forever.
 */
export function isValidCron(cronExpr: string): boolean {
  try {
    cronParser.parseExpression(cronExpr);
    return true;
  } catch {
    return false;
  }
}

interface InternalQueryResult {
  columns: Array<{ key: string; label: string; type: string }>;
  rows: Record<string, unknown>[];
}

/**
 * Run a saved ReportSpec via analytics' internal service-token route.
 *
 * Deliberately THROWS on any failure, unlike the fail-open `analytics-client`
 * used on the interactive read path: a scheduled email that silently ships zero
 * rows because analytics was down looks exactly like "the business did nothing
 * this week", which is worse than no email at all. The caller records the error
 * and still advances nextRunAt.
 */
async function runSpecInternally(tenantId: string, spec: unknown, svc: string, audience: Actor[]): Promise<InternalQueryResult> {
  // ANALYTICS_SERVICE_URL carries the `/api/v1/analytics` suffix by convention;
  // the internal route lives at `/api/v1/internal/analytics/query`, so derive the
  // service root rather than assuming the base.
  const configured = process.env.ANALYTICS_SERVICE_URL ?? 'http://localhost:3008/api/v1/analytics';
  const root = configured.replace(/\/api\/v1\/analytics\/?$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SCHEDULE_QUERY_TIMEOUT_MS);
  try {
    const res = await fetch(`${root}/api/v1/internal/analytics/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-service-token': svc, 'x-tenant-id': tenantId },
      body: JSON.stringify({ tenantId, spec, audience }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`analytics query failed: ${res.status} ${text.slice(0, 300)}`);
    }
    const body = (await res.json()) as { data?: InternalQueryResult };
    if (!body?.data) throw new Error('analytics query returned no data');
    return { columns: body.data.columns ?? [], rows: body.data.rows ?? [] };
  } finally {
    clearTimeout(timer);
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildHtmlBody(reportName: string, format: string, csv: string, now: Date, rowCount: number): string {
  return `
          <p>Your scheduled report <strong>${escapeHtml(reportName)}</strong> (${escapeHtml(format)}).</p>
          <pre style="white-space:pre-wrap;font-size:11px">${escapeHtml(csv)}</pre>
          <p><small>Generated: ${now.toISOString()} — ${rowCount} row(s)</small></p>`;
}

/**
 * Deliver a rendered report to its recipients through the SAME comm-service
 * outbox email path both schedule models use. Throws on a non-2xx so the caller
 * records the failure (nextRunAt is still advanced by the caller's `finally`, so
 * a broken report never hot-loops every tick).
 */
async function deliverReportEmail(
  comm: string,
  svc: string,
  tenantId: string,
  recipients: string[],
  subject: string,
  htmlBody: string
): Promise<void> {
  const res = await fetch(`${comm}/api/v1/internal/outbox/email-broadcast`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-service-token': svc,
      'x-tenant-id': tenantId,
    },
    body: JSON.stringify({ tenantId, recipients, subject, htmlBody }),
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`email-broadcast failed: ${res.status} ${bodyText.slice(0, 500)}`);
  }
}

/**
 * What one tick needs that does not change between tables.
 *
 * The three schedule models are the same shape - find the rows whose nextRunAt has
 * passed, do something per row, and always advance nextRunAt so a broken row cannot
 * hot-loop - so they run through one function rather than three copies that drift.
 */
interface TickContext {
  now: Date;
  comm: string;
  svc: string;
}

/**
 * One table's due rows, run one row at a time.
 *
 * `advance` runs in a `finally` and swallows its own failure, exactly as the three
 * copies did: the next fire time must move even when the report could not be built or
 * delivered, because a schedule stuck on a failing run every 60 seconds is a worse
 * failure than a missed report.
 */
async function processDue<S>(
  label: string,
  findDue: () => Promise<S[]>,
  handle: (row: S) => Promise<void>,
  advance: (row: S, failure: string | null) => Promise<void>
): Promise<number> {
  const due = await findDue();
  for (const row of due) {
    let failure: string | null = null;
    try {
      await handle(row);
    } catch (err) {
      failure = (err as Error)?.message ?? String(err);
      console.error(`${label} failed:`, err);
    } finally {
      try {
        await advance(row, failure);
      } catch (err) {
        console.error(`${label} nextRunAt advance failed:`, err);
      }
    }
  }
  return due.length;
}

/** Saved ReportSchedule rows: the self-serve builder's scheduled reports. */
async function processSavedReportSchedules(prisma: ReportingPrisma, ctx: TickContext): Promise<number> {
  return processDue(
    'ReportSchedule',
    () =>
      prisma.reportSchedule.findMany({
        where: { isActive: true, nextRunAt: { lte: ctx.now } },
        include: { report: true },
        take: BATCH,
      }),
    async (schedule) => {
      // Run the saved report of ANY dataset (was hard-cast to 'deals'). Datasets
      // the background path can't source degrade to an empty result rather than
      // throwing - see report-engine.executeReportViaServiceToken.
      const { recipients, audience } = await resolveAudience(schedule);
      const columns = schedule.report.columns as string[];
      const result = await executeReport(
        prisma,
        schedule.tenantId,
        {
          objectType: (schedule.report.objectType as ReportObjectType) ?? 'deals',
          columns,
          filters: (schedule.report.filters as never) ?? [],
          groupBy: schedule.report.groupBy ?? undefined,
          sortBy: schedule.report.sortBy ?? undefined,
          sortDir: (schedule.report.sortDir ?? 'desc') as 'desc',
          limit: 2000,
          offset: 0,
        },
        { serviceToken: ctx.svc, audience }
      );

      if (result.total > result.rows.length) throw new Error('Report exceeds delivery limit. Narrow the filter.');
      const csv = await exportToCsv(result.rows, columns);
      await deliverReportEmail(
        ctx.comm,
        ctx.svc,
        schedule.tenantId,
        recipients,
        schedule.subject ?? `Scheduled Report: ${schedule.report.name}`,
        buildHtmlBody(schedule.report.name, 'CSV preview', csv, ctx.now, result.rows.length)
      );
    },
    async (schedule) => {
      await prisma.reportSchedule.update({
        where: { id: schedule.id },
        data: { lastRunAt: ctx.now, nextRunAt: computeNextRun(schedule.cron, ctx.now) },
      });
    }
  );
}

/**
 * DefinitionReportSchedule rows: the legacy template-based ReportDefinition path.
 * This is the path RR-H20 flagged as never executing; it renders and delivers
 * through the same outbox email path as the self-serve schedules above.
 */
async function processDefinitionSchedules(prisma: ReportingPrisma, ctx: TickContext): Promise<number> {
  return processDue(
    'DefinitionReportSchedule',
    () =>
      prisma.definitionReportSchedule.findMany({
        where: { isActive: true, nextRunAt: { lte: ctx.now } },
        include: { report: true },
        take: BATCH,
      }),
    async (schedule) => {
      const { recipients, audience } = await resolveAudience(schedule);
      const spec = (schedule.report.querySpec ?? {}) as QuerySpec;
      const result = await executeDefinitionReport(schedule.tenantId, schedule.report.datasource, spec, {}, audience);
      const columns = spec.columns && spec.columns.length > 0 ? spec.columns : result.columns;
      const csv = await exportToCsv(result.rows, columns);
      await deliverReportEmail(
        ctx.comm,
        ctx.svc,
        schedule.tenantId,
        recipients,
        `Scheduled Report: ${schedule.report.name}`,
        buildHtmlBody(schedule.report.name, 'CSV preview', csv, ctx.now, result.rows.length)
      );
    },
    async (schedule) => {
      await prisma.definitionReportSchedule.update({
        where: { id: schedule.id },
        data: { lastRunAt: ctx.now, nextRunAt: computeNextRun(schedule.cron, ctx.now) },
      });
    }
  );
}

/**
 * BiReportSchedule rows: the modern ReportSpec path.
 *
 * A cron run has no logged-in user, and analytics' public `/query` derives the tenant
 * from the caller's JWT, so this goes through analytics' internal service-token route
 * with an explicit tenantId. Unlike the two above, a failure is also persisted to
 * `lastError`: an email subscription that silently stops arriving is worse than one
 * that reports why.
 */
async function processBiReportSchedules(prisma: ReportingPrisma, ctx: TickContext): Promise<number> {
  return processDue(
    'BiReportSchedule',
    () =>
      prisma.biReportSchedule.findMany({
        where: { isActive: true, nextRunAt: { lte: ctx.now } },
        include: { report: true },
        take: BATCH,
      }),
    async (schedule) => {
      const { recipients, audience } = await resolveAudience(schedule, schedule.report.spec);
      const result = await runSpecInternally(schedule.tenantId, schedule.report.spec, ctx.svc, audience);
      // Column order/labels come from the compiler, so the CSV matches the
      // on-screen report. toCsv (not exportToCsv) because it also neutralises
      // formula-injection - this CSV is emailed straight to people who open it.
      const csv = toCsv(result.columns, result.rows);
      await deliverReportEmail(
        ctx.comm,
        ctx.svc,
        schedule.tenantId,
        recipients,
        schedule.subject ?? `Scheduled Report: ${schedule.report.name}`,
        buildHtmlBody(schedule.report.name, 'CSV preview', csv, ctx.now, result.rows.length)
      );
    },
    async (schedule, failure) => {
      await prisma.biReportSchedule.update({
        where: { id: schedule.id },
        data: {
          lastRunAt: ctx.now,
          nextRunAt: computeNextRun(schedule.cron, ctx.now),
          lastError: failure ? failure.slice(0, 500) : null,
        },
      });
    }
  );
}

/** The three schedule tables, with the name nexus_active_tenants() is asked about. */
const SCHEDULE_TABLES = [
  { dbTable: 'ReportSchedule', run: processSavedReportSchedules, key: 'savedProcessed' },
  { dbTable: 'DefinitionReportSchedule', run: processDefinitionSchedules, key: 'definitionProcessed' },
  { dbTable: 'BiReportSchedule', run: processBiReportSchedules, key: 'biProcessed' },
] as const;

/**
 * Single consolidated pass over ALL THREE schedule models.
 *
 * A tenant walk: ask `nexus_active_tenants()` which tenants have a row of each kind,
 * then run that table's due rows inside that tenant's scope through the tenant-scoped
 * client, so the policies decide what is visible. Before this, the runner read every
 * schedule in the fleet through the plain client and filtered by nothing - the plain
 * client returns rows, so nothing ever said the scan was wrong, which is the quiet
 * version of the same hole the sweeps had.
 *
 * Exported so it can be driven by the interval runner (index.ts) or triggered
 * directly (reports.service.processSchedules / tests).
 */
export async function runDueSchedules(
  prisma: ReportingPrisma
): Promise<{ savedProcessed: number; definitionProcessed: number; biProcessed: number }> {
  // The tenant list is the one read that cannot run inside a tenant, so it needs the
  // client underneath whatever this was handed: rawClientOf returns the raw client
  // behind a scoped one, and the client itself when it is already raw.
  const raw = rawClientOf(prisma);
  const ctx: TickContext = {
    now: new Date(),
    svc: process.env.INTERNAL_SERVICE_TOKEN ?? '',
    comm: process.env.COMM_SERVICE_URL ?? 'http://localhost:3009',
  };

  const counts: Record<string, number> = {};
  for (const table of SCHEDULE_TABLES) {
    const tenants = await activeTenants(raw, table.dbTable);
    let processed = 0;
    for (const tenantId of tenants) {
      processed += await runInTenantScope({ tenantId }, () => table.run(prisma, ctx));
    }
    counts[table.key] = processed;
  }
  return {
    savedProcessed: counts.savedProcessed ?? 0,
    definitionProcessed: counts.definitionProcessed ?? 0,
    biProcessed: counts.biProcessed ?? 0,
  };
}

export function startScheduleRunner(prisma: ReportingPrisma): NodeJS.Timeout {
  // Reentrancy guard: a slow tick must not overlap the next interval fire, which
  // would double-run due schedules.
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runDueSchedules(prisma);
    } catch (err) {
      console.error('Schedule runner tick failed:', err);
    } finally {
      running = false;
    }
  }, CHECK_INTERVAL_MS);
}
