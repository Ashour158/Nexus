import { resolveAudience, type Actor } from './report-audience.js';
import { dashboardSpec } from './report-spec.js';
import { CronExpressionParser } from 'cron-parser';
import { activeTenants, currentInternalServiceToken, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { ReportingPrisma } from '../prisma.js';
import { executeReport, type ReportObjectType } from './report-engine.js';
import type { ExportColumn } from './bi-export.js';
import { executeReport as executeDefinitionReport, type QuerySpec } from '../services/executor.service.js';

const CHECK_INTERVAL_MS = 60 * 1000;
const BATCH = 20;

// Missing service credentials must deny downloads and leave the scheduled
// failure visible without taking the entire timer loop down.
function reportServiceToken(): string {
  try { return currentInternalServiceToken(); }
  catch { return ''; }
}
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
    const it = CronExpressionParser.parse(cronExpr, { currentDate: from, tz:'UTC' });
    return it.next().toDate();
  } catch {
    const fallback = new Date(from);
    fallback.setUTCDate(fallback.getUTCDate() + 1);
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
    if (typeof cronExpr!=='string' || cronExpr.trim().split(/\s+/).length!==5 || cronExpr.length>128)return false;
    CronExpressionParser.parse(cronExpr,{tz:'UTC'}).next();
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
  const root = configured.replace(/(?:\/api\/v1(?:\/analytics)?)?\/?$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SCHEDULE_QUERY_TIMEOUT_MS);
  try {
    const res = await fetch(`${root}/api/v1/internal/analytics/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-service-token': svc, 'x-tenant-id': tenantId },
      body: JSON.stringify({ tenantId, spec, audience }),
      redirect:'error',signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error('Analytics report unavailable');
    }
    const body = (await res.json()) as { data?: InternalQueryResult };
    if (!Array.isArray(body?.data?.rows)) throw new Error('analytics query returned no data');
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

type Model = 'saved' | 'definition' | 'bi';

function buildHtmlBody(model: Model, schedule: { id: string; format: string }, now: Date) {
  const origin = process.env.WEB_APP_URL ?? (process.env.NODE_ENV==='production'?'':'http://localhost:3000');
  const url = new URL('/reports/download', origin);
  if (url.username || url.password || (url.protocol !== 'https:' && !(process.env.NODE_ENV!=='production' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
    throw Error('Configure a secure dashboard origin.');
  }
  url.search = new URLSearchParams({ model, id: schedule.id, run: now.toISOString(),format:schedule.format }).toString();
  return '<p>A scheduled report is ready.</p><p><a href="' + escapeHtml(url.toString()) +
    '">Sign in to download</a></p><p>Current records and access are checked when you download. ' +
    'This link expires after seven days or at the next run, whichever comes first.</p>';
}

// Every download requires a live signed-in recipient. Re-run the same query
// used at scheduling time so a revoked field never survives in a cached file.
export async function loadScheduledDownload(
  prisma: ReportingPrisma, tenantId: string, actorId: string, model: Model, id: string, run: string,
) {
  const time = Date.parse(run);
  const svc = reportServiceToken();
  const now = Date.now();
  if (!svc || !Number.isFinite(time) || new Date(time).toISOString() !== run ||
      time > now || now - time >= 7 * 86400000) return null;
  const selection = { where: { tenantId, id, isActive: true, lastRunAt: new Date(time) }, include: { report: true } } as const;
  const schedule = model === 'saved' ? await prisma.reportSchedule.findFirst(selection)
    : model === 'definition' ? await prisma.definitionReportSchedule.findFirst(selection)
    : model === 'bi' ? await prisma.biReportSchedule.findFirst(selection) : null;
  if (!schedule || schedule.tenantId !== tenantId || schedule.lastRunAt?.getTime() !== time || !schedule.isActive ||
      schedule.report.updatedAt > new Date(time) || ('lastError' in schedule && schedule.lastError)) return null;
  const { report } = schedule;
  const resolved = await resolveAudience(schedule, 'spec' in report ? report.spec : undefined);
  if (!resolved.recipientIds.includes(actorId)) return null;
  const { audience } = resolved;
  let columns: ExportColumn[], rows: Record<string,unknown>[];
  if ('spec' in report) {
    ({ rows, columns } = await runSpecInternally(tenantId, report.spec, svc, audience));
  } else if ('querySpec' in report) {
    const spec = (report.querySpec ?? {}) as QuerySpec;
    const result = await executeDefinitionReport(tenantId, report.datasource, spec, {}, audience);
    columns = (spec.columns?.length ? spec.columns : result.columns).map(key => ({ key, label: key }));
    rows = result.rows;
  } else {
    const names = report.columns as string[];
    columns = names.map(key => ({key, label:key}));
    const result = await executeReport(prisma, tenantId, {
      objectType: report.objectType as ReportObjectType, columns: names, filters: (report.filters as never) ?? [],
      groupBy: report.groupBy ?? undefined, sortBy: report.sortBy ?? undefined,
      sortDir: (report.sortDir ?? 'desc') as 'desc', limit: 2000, offset: 0,
    }, { serviceToken: svc, audience });
    if (result.total !== result.rows.length) throw Error('Cannot deliver a partial report.');
    rows = result.rows;
  }
  if (rows.length > 2000) throw Error('Narrow the filter before downloading.');
  return { columns, rows, reportId: report.id, reportName: report.name };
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
  htmlBody: string,
  reportRun: string
): Promise<void> {
  if(!svc||!recipients.length)throw Error('Report queue unavailable');
  const root=comm.replace(/(?:\/api\/v1)?\/?$/, '');
  const res = await fetch(`${root}/api/v1/internal/outbox/email-broadcast`, {
    redirect:'error',signal:AbortSignal.timeout(15000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-service-token': svc,
      'x-tenant-id': tenantId,
    },
    body: JSON.stringify({ tenantId, recipients, subject, htmlBody, reportRun }),
  });
  const receipt = res.ok ? await res.json() as {success?:boolean;data?:{queued?:number}} : null;
  if (!receipt?.success || receipt.data?.queued!==recipients.length)throw new Error('Queue did not confirm every recipient');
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

const incomplete='The last run was interrupted. Check delivery before scheduling another run.';
const accessFailure='Check report ownership, recipient verification and dataset access.';
type ScheduledRow={id:string;tenantId:string;nextRunAt:Date|null;cron:string;updatedAt?:Date};
type ScheduleWrite=(args:{
  where:{id:string;tenantId:string;isActive:true;nextRunAt:Date|null;updatedAt?:Date;lastRunAt?:Date};
  data:{lastRunAt?:Date;nextRunAt?:Date;lastError:string|null};
})=>Promise<{count:number}>;

// Reserve the occurrence before contacting any external service. A crashed worker
// leaves an explicit interrupted status and a future run, never a false delivery.
async function processMail<S extends ScheduledRow>(
  now:Date, findDue:()=>Promise<S[]>, write:ScheduleWrite, handle:(row:S)=>Promise<void>
):Promise<number>{
  let processed=0;
  for(const row of await findDue()){
    const where={id:row.id,tenantId:row.tenantId,isActive:true as const};
    const nextRunAt=computeNextRun(row.cron,now);
    try{
      const claim=await write({
        where:{...where,nextRunAt:row.nextRunAt,...(row.updatedAt&&{updatedAt:row.updatedAt})},
        data:{lastRunAt:now,nextRunAt,lastError:incomplete},
      });
      if(!claim.count)continue;
      processed++;
      let lastError:string|null=null;
      try{
        if(!isValidCron(row.cron))throw Error('Invalid schedule');
        await handle(row);
      }catch(error){
        const reason=error instanceof Error?error.message:'';
        lastError=/eligible report recipients|access revoked|ownership/i.test(reason)?accessFailure:
          /delivery limit|partial report/i.test(reason)?'Narrow the report to 2,000 rows or fewer.':
          /Queue did not confirm/i.test(reason)?'Email queue did not confirm delivery. Check recipient status before retrying.':
          'Report could not be queued. Check the schedule, sources and delivery services.';
      }
      await write({where:{...where,lastRunAt:now,nextRunAt},data:{lastError}});
    }catch{
      console.error('Report schedule persistence failed',{tenantId:row.tenantId,id:row.id});
    }
  }
  return processed;
}

/** Saved ReportSchedule rows: the self-serve builder's scheduled reports. */
async function processSavedReportSchedules(prisma: ReportingPrisma, ctx: TickContext): Promise<number> {
  return processMail(
    ctx.now,
    () =>
      prisma.reportSchedule.findMany({
        where: { isActive: true, nextRunAt: { lte: ctx.now } },
        include: { report: true },
        orderBy:[{nextRunAt:'asc'},{id:'asc'}],take: BATCH,
      }),
    args=>prisma.reportSchedule.updateMany(args),
    async (schedule) => {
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

      if (result.total !== result.rows.length) throw new Error('Report exceeds delivery limit. Narrow the filter.');
      await deliverReportEmail(
        ctx.comm,
        ctx.svc,
        schedule.tenantId,
        recipients,
        schedule.subject ?? `Scheduled Report: ${schedule.report.name}`,
        buildHtmlBody('saved', schedule, ctx.now),
        'saved:' + schedule.id + ':' + ctx.now.getTime()
      );
    },
  );
}

/**
 * DefinitionReportSchedule rows: the legacy template-based ReportDefinition path.
 * This is the path RR-H20 flagged as never executing; it renders and delivers
 * through the same outbox email path as the self-serve schedules above.
 */
async function processDefinitionSchedules(prisma: ReportingPrisma, ctx: TickContext): Promise<number> {
  return processMail(
    ctx.now,
    () =>
      prisma.definitionReportSchedule.findMany({
        where: { isActive: true, nextRunAt: { lte: ctx.now } },
        include: { report: true },
        orderBy:[{nextRunAt:'asc'},{id:'asc'}],take: BATCH,
      }),
    args=>prisma.definitionReportSchedule.updateMany(args),
    async (schedule) => {
      const { recipients, audience } = await resolveAudience(schedule);
      const spec = (schedule.report.querySpec ?? {}) as QuerySpec;
      const result = await executeDefinitionReport(schedule.tenantId, schedule.report.datasource, spec, {}, audience);
      if (result.rows.length > 2000) throw Error('Report exceeds delivery limit.');
      await deliverReportEmail(
        ctx.comm,
        ctx.svc,
        schedule.tenantId,
        recipients,
        `Scheduled Report: ${schedule.report.name}`,
        buildHtmlBody('definition', schedule, ctx.now),
        'definition:' + schedule.id + ':' + ctx.now.getTime()
      );
    },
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
  return processMail(
    ctx.now,
    () =>
      prisma.biReportSchedule.findMany({
        where: { isActive: true, nextRunAt: { lte: ctx.now } },
        include: { report: true },
        orderBy:[{nextRunAt:'asc'},{id:'asc'}],take: BATCH,
      }),
    args=>prisma.biReportSchedule.updateMany(args),
    async (schedule) => {
      const { recipients, audience } = await resolveAudience(schedule, schedule.report.spec);
      const result = await runSpecInternally(schedule.tenantId, schedule.report.spec, ctx.svc, audience);
      if (result.rows.length > 2000) throw Error('Report exceeds delivery limit.');
      await deliverReportEmail(
        ctx.comm,
        ctx.svc,
        schedule.tenantId,
        recipients,
        schedule.subject ?? `Scheduled Report: ${schedule.report.name}`,
        buildHtmlBody('bi', schedule, ctx.now),
        'bi:' + schedule.id + ':' + ctx.now.getTime()
      );
    },
  );
}

// In-app dashboard checks never queue outbound mail or retain protected rows.
// The workbook is always rebuilt under the signed-in user's current grants.
async function processDashboardSchedules(prisma: ReportingPrisma, ctx: TickContext) {
  return processDue(
    'BiDashboard',
    () => prisma.biDashboard.findMany({
      where: { scheduleCron: { not: null }, nextRunAt: { lte: ctx.now } },
      include: { widgets: true }, orderBy: { nextRunAt: 'asc' }, take: BATCH,
    }),
    async dashboard => {
      const { tenantId, ownerId, scheduleEmail, widgets } = dashboard;
      if (!ctx.svc || !scheduleEmail || !widgets.length) throw Error('Dashboard cannot run');
      const schedule = { tenantId, recipients: [scheduleEmail], report: { tenantId, ownerId, isShared: false } };
      try {
        for (const widget of widgets) {
          if (widget.tenantId !== tenantId) throw Error('Invalid widget');
          const spec = dashboardSpec(widget.spec);
          const { audience } = await resolveAudience(schedule, spec);
          await runSpecInternally(tenantId, spec, ctx.svc, audience);
        }
      } catch {
        throw Error('Check dashboard access, filters and analytics availability.');
      }
    },
    async (dashboard, failure) => {
      await prisma.biDashboard.updateMany({
        where: { tenantId: dashboard.tenantId, id: dashboard.id, nextRunAt: dashboard.nextRunAt, updatedAt: dashboard.updatedAt },
        data: {
          lastRunAt: ctx.now, lastRunError: failure, lastRunWidgets: failure ? null : dashboard.widgets.length,
          nextRunAt: computeNextRun(dashboard.scheduleCron!, ctx.now),
        },
      });
    }
  );
}

/** The schedule tables, with the name nexus_active_tenants() is asked about. */
const SCHEDULE_TABLES = [
  { dbTable: 'BiDashboard', run: processDashboardSchedules, key: 'dashboardsProcessed' },
  { dbTable: 'ReportSchedule', run: processSavedReportSchedules, key: 'savedProcessed' },
  { dbTable: 'DefinitionReportSchedule', run: processDefinitionSchedules, key: 'definitionProcessed' },
  { dbTable: 'BiReportSchedule', run: processBiReportSchedules, key: 'biProcessed' },
] as const;

/**
 * Single consolidated pass over the schedule models.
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
): Promise<{ dashboardsProcessed: number; savedProcessed: number; definitionProcessed: number; biProcessed: number }> {
  // The tenant list is the one read that cannot run inside a tenant, so it needs the
  // client underneath whatever this was handed: rawClientOf returns the raw client
  // behind a scoped one, and the client itself when it is already raw.
  const raw = rawClientOf(prisma);
  const ctx: TickContext = {
    now: new Date(),
    svc: reportServiceToken(),
    comm: process.env.COMM_SERVICE_URL ?? 'http://localhost:3009',
  };

  const counts: Record<string, number> = {};
  for (const table of SCHEDULE_TABLES) {
    const tenants = await activeTenants(raw, table.dbTable);
    let processed = 0;
    for (const tenantId of tenants) {
      try {
        processed += await runInTenantScope({ tenantId }, () => table.run(prisma, ctx));
      }catch{
        console.error('Schedule tenant pass failed',{tenantId,table:table.dbTable});
      }
    }
    counts[table.key] = processed;
  }
  return {
    dashboardsProcessed: counts.dashboardsProcessed ?? 0,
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
