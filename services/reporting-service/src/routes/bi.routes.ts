import { withDeliveryStatus } from '../lib/report-delivery.js';
/**
 * Self-serve BI — saved reports & dashboards CRUD (ReportSpec-based).
 *
 * Additive, tenant-scoped, permission-guarded. Stores ReportSpec DEFINITIONS;
 * analytics-service executes them. The "run" convenience validates the spec
 * then calls analytics-service (guarded / fail-open) and returns rows.
 *
 * Permissions: ANALYTICS.READ for reads, ANALYTICS.EXPORT for writes and downloads —
 * these are the closest BI/reporting grants exposed by @nexus/service-utils.
 */
import { verifiedRecipients } from '../lib/report-audience.js';
import type { FastifyInstance } from 'fastify';
import { checkPermission, NexusError, PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import { Prisma } from '../../../../node_modules/.prisma/reporting-client/index.js';
import type { ReportingPrisma } from '../prisma.js';
import { dashboardSpec, validateReportSpec, isValidChartType } from '../lib/report-spec.js';
import { runReportSpec } from '../lib/analytics-client.js';
import { computeNextRun, isValidCron } from '../lib/schedule-runner.js';
import {
  dashboardWorkbook,
  EXPORT_FORMATS,
  isExportFormat,
  renderPdfViaDocumentService,
  toCsv,
  toPrintableHtml,
  toXlsx,
  type ExportColumn,
} from '../lib/bi-export.js';
import { createReportAuditLogger } from '../lib/audit-logger.js';

const READ = { preHandler: requirePermission(PERMISSIONS.ANALYTICS.READ) };
const WRITE = { preHandler: requirePermission(PERMISSIONS.ANALYTICS.EXPORT) };

function notFound(reply: any, requestId: unknown) {
  return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId } });
}

function unprocessable(reply: any, requestId: unknown, errors: string[]) {
  return reply
    .code(422)
    .send({ success: false, error: { code: 'INVALID_SPEC', message: 'Invalid ReportSpec', details: errors, requestId } });
}

// Cron executes with a service credential, so authorize the underlying data
// when saving/changing the spec and when enabling or redirecting a schedule.
function authorizeReport(jwt: JwtPayload, value: unknown) {
  const { spec } = validateReportSpec(value);
  if (!spec) throw new NexusError('VALIDATION_ERROR', 'Invalid report spec', 422);
  const resources: Record<string, string> = {
    revenue: 'deals', orders: 'quotes', commissions: 'commission', subscriptions: 'billing',
  };
  for (const { dataset } of [spec, ...(spec.joins ?? [])]) {
    const permission = `${resources[dataset] ?? dataset}:read:all`;
    if ((permission === 'deals:read:all' && jwt.roles?.includes('READ_ONLY')) || !checkPermission(jwt.permissions ?? [], permission) || !checkPermission(jwt.permissions ?? [], PERMISSIONS.ANALYTICS.READ)) {
      throw new NexusError('FORBIDDEN', 'Tenant-wide dataset read access is required', 403);
    }
  }
}

function widgetInputError(body: { title?: string; position?: unknown; sortOrder?: number; updatedAt?: string }) {
  if (body.title !== undefined && (typeof body.title !== 'string' || !body.title.trim())) return 'Title is required';
  if (body.updatedAt !== undefined && (typeof body.updatedAt !== 'string' || !Number.isFinite(Date.parse(body.updatedAt)))) {
    return 'Invalid widget timestamp';
  }
  if (body.sortOrder !== undefined && (!Number.isSafeInteger(body.sortOrder) || body.sortOrder < 0 || body.sortOrder > 2147483647)) {
    return 'Invalid widget order';
  }
  if (body.position !== undefined && (!body.position || typeof body.position !== 'object' || Array.isArray(body.position) ||
      Object.entries(body.position).some(([key, n]) => !['x','y','w','h'].includes(key) ||
        !Number.isSafeInteger(n) || n < (key === 'w' || key === 'h' ? 1 : 0) || (key === 'w' && n > 12)))) {
    return 'Invalid widget position or size';
  }
  return null;
}

export async function registerBiRoutes(app: FastifyInstance, prisma: ReportingPrisma): Promise<void> {
  const audit = createReportAuditLogger(prisma);

  // ─── Saved reports ─────────────────────────────────────────────────────────

  // List: own reports + tenant-shared reports.
  app.get('/api/v1/bi/reports', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const reports = await prisma.biSavedReport.findMany({
      where: {
        tenantId: jwt.tenantId,
        OR: [{ ownerId: jwt.sub }, { isShared: true }],
      },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });
    return reply.send({ success: true, data: reports });
  });

  app.get('/api/v1/bi/reports/:id', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const report = await prisma.biSavedReport.findFirst({
      where: { id, tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] },
    });
    if (!report) return notFound(reply, req.id);
    return reply.send({ success: true, data: report });
  });

  app.post('/api/v1/bi/reports', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const body = req.body as { name?: string; description?: string; spec?: unknown; isShared?: boolean };
    if (typeof body.name !== 'string' || body.name.trim().length === 0) {
      return unprocessable(reply, req.id, ['name is required']);
    }
    const validation = validateReportSpec(body.spec);
    if (!validation.valid) return unprocessable(reply, req.id, validation.errors);
    authorizeReport(jwt, validation.spec);

    const report = await prisma.biSavedReport.create({
      data: {
        tenantId: jwt.tenantId,
        ownerId: jwt.sub,
        name: body.name,
        description: body.description,
        spec: validation.spec as unknown as Prisma.InputJsonValue,
        isShared: body.isShared ?? false,
      },
    });
    return reply.code(201).send({ success: true, data: report });
  });

  app.patch('/api/v1/bi/reports/:id', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const body = req.body as { name?: string; description?: string | null; spec?: unknown; isShared?: boolean };

    // Only the owner may mutate a report.
    const existing = await prisma.biSavedReport.findFirst({ where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub } });
    if (!existing) return notFound(reply, req.id);

    let specJson: Prisma.InputJsonValue | undefined;
    if (body.spec !== undefined) {
      const validation = validateReportSpec(body.spec);
      if (!validation.valid) return unprocessable(reply, req.id, validation.errors);
      authorizeReport(jwt, validation.spec);
      specJson = validation.spec as unknown as Prisma.InputJsonValue;
    }

    const report = await prisma.biSavedReport.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(specJson !== undefined ? { spec: specJson } : {}),
        ...(body.isShared !== undefined ? { isShared: body.isShared } : {}),
      },
    });
    return reply.send({ success: true, data: report });
  });

  app.delete('/api/v1/bi/reports/:id', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const existing = await prisma.biSavedReport.findFirst({ where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub } });
    const result = await prisma.biSavedReport.deleteMany({ where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub } });
    if (result.count === 0) return notFound(reply, req.id);
    audit
      .log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_deleted', reportId: id, reportName: existing?.name ?? id })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));
    return reply.send({ success: true });
  });

  // ─── Export ────────────────────────────────────────────────────────────────
  // GET /api/v1/bi/reports/:id/export?format=csv|xlsx|pdf
  // Real files: a genuine .xlsx workbook and a genuine PDF (rendered by
  // document-service, which already runs the headless Chromium).
  app.get('/api/v1/bi/reports/:id/export', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const format = ((req.query as { format?: string }).format ?? 'csv').toLowerCase();
    if (!isExportFormat(format)) {
      return reply.code(422).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: `format must be one of ${EXPORT_FORMATS.join(', ')}`, requestId: req.id },
      });
    }

    const report = await prisma.biSavedReport.findFirst({
      where: { id, tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] },
    });
    if (!report) return notFound(reply, req.id);

    const validation = validateReportSpec(report.spec);
    if (!validation.valid) return unprocessable(reply, req.id, validation.errors);
    authorizeReport(jwt, validation.spec);

    const result = await runReportSpec(jwt.tenantId, validation.spec, req.headers.authorization);
    // Unlike the interactive /run (which degrades to empty rows), an export must
    // NOT hand back a file that looks like "no data" when analytics was simply
    // unreachable — a spreadsheet is trusted and forwarded onward.
    if (!result) {
      return reply.code(502).send({
        success: false,
        error: { code: 'ANALYTICS_UNAVAILABLE', message: 'Could not query analytics; export not produced', requestId: req.id },
      });
    }

    const columns = (result.columns as ExportColumn[] | undefined) ?? [];
    const rows = result.rows ?? [];
    // Fall back to row keys if the engine returned rows but no column metadata.
    const cols: ExportColumn[] =
      columns.length > 0
        ? columns
        : Object.keys((rows[0] as Record<string, unknown>) ?? {}).map((k) => ({ key: k, label: k }));

    const safeName = (report.name || 'report').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);

    audit
      .log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_exported', reportId: id, reportName: report.name, format })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));

    if (format === 'csv') {
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="${safeName}.csv"`);
      return reply.send(toCsv(cols, rows));
    }

    if (format === 'xlsx') {
      const buf = toXlsx(cols, rows, report.name);
      reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      reply.header('Content-Disposition', `attachment; filename="${safeName}.xlsx"`);
      return reply.send(buf);
    }

    const html = toPrintableHtml(report.name, cols, rows, new Date());
    try {
      const pdf = await renderPdfViaDocumentService(html);
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', `attachment; filename="${safeName}.pdf"`);
      return reply.send(pdf);
    } catch (err) {
      app.log.warn({ err }, 'pdf render failed');
      return reply.code(502).send({
        success: false,
        error: { code: 'PDF_RENDER_FAILED', message: (err as Error)?.message ?? 'render failed', requestId: req.id },
      });
    }
  });

  // ─── Schedules / subscriptions ─────────────────────────────────────────────
  // Recurring email delivery of a saved BI report. The runner
  // (lib/schedule-runner.ts) executes the spec on the cron and mails a CSV.

  app.get('/api/v1/bi/reports/:id/schedules', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const report = await prisma.biSavedReport.findFirst({
      where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub },
    });
    if (!report) return notFound(reply, req.id);
    const schedules = await prisma.biReportSchedule.findMany({
      where: { reportId: id, tenantId: jwt.tenantId },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    return reply.send({ success: true, data: await withDeliveryStatus(jwt.tenantId, 'bi', schedules) });
  });

  app.post('/api/v1/bi/reports/:id/schedules', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const report = await prisma.biSavedReport.findFirst({
      where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub },
    });
    if (!report) return notFound(reply, req.id);

    const body = (req.body ?? {}) as {
      cron?: string;
      cronExpr?: string;
      recipients?: string[];
      format?: string;
      subject?: string;
    };
    // Accept `cron` or the legacy saved-report spelling `cronExpr`.
    const cron = body.cron ?? body.cronExpr;
    const errors: string[] = [];
    if (typeof cron !== 'string' || cron.trim().length === 0) errors.push('cron is required');
    if (!Array.isArray(body.recipients) || body.recipients.length === 0) {
      errors.push('recipients must be a non-empty array');
    } else if (body.recipients.some((r) => typeof r !== 'string' || !r.includes('@'))) {
      errors.push('recipients must all be email addresses');
    }
    // Reject a cron the runner cannot parse at CREATE time rather than letting it
    // silently fall back to "tomorrow" forever on every tick.
    if (typeof cron === 'string' && cron.trim().length > 0 && !isValidCron(cron)) {
      errors.push(`unparseable cron expression: ${cron}`);
    }
    if (errors.length > 0) {
      return reply
        .code(422)
        .send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid schedule', details: errors, requestId: req.id } });
    }

    // The spec must be runnable now, or the subscription would only fail later,
    // in the background, where nobody is watching.
    const validation = validateReportSpec(report.spec);
    if (!validation.valid) return unprocessable(reply, req.id, validation.errors);
    authorizeReport(jwt, validation.spec);

    const recipients=await verifiedRecipients({tenantId:jwt.tenantId,report,recipients:body.recipients!},report.spec);
    if(!recipients || (body.format!==undefined&&!['xlsx','csv'].includes(body.format)))return unprocessable(reply,req.id,['Check format, verified recipients and report access.']);
    const schedule = await prisma.biReportSchedule.create({
      data: {
        tenantId: jwt.tenantId,
        reportId: id,
        cron: cron as string,
        recipients,
        format: body.format ?? 'csv',
        subject: body.subject,
        nextRunAt: computeNextRun(cron as string, new Date()),
      },
    });
    audit
      .log({
        tenantId: jwt.tenantId,
        userId: jwt.sub,
        action: 'report_scheduled',
        reportId: id,
        reportName: report.name,
        format: body.format ?? 'csv',
      })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));
    return reply.code(201).send({ success: true, data: schedule });
  });

  app.patch('/api/v1/bi/schedules/:scheduleId', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { scheduleId } = req.params as { scheduleId: string };
    const body = (req.body ?? {}) as {
      cron?: string;
      recipients?: string[];
      format?: string;
      subject?: string;
      isActive?: boolean;
    };
    if (body.cron !== undefined && !isValidCron(body.cron)) {
      return reply.code(422).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: `unparseable cron expression: ${body.cron}`, requestId: req.id },
      });
    }

    const schedule = await prisma.biReportSchedule.findFirst({
      where: { id: scheduleId, tenantId: jwt.tenantId, report: { ownerId: jwt.sub, tenantId: jwt.tenantId } },
      include: { report: true },
    });
    if (!schedule) return notFound(reply, req.id);
    authorizeReport(jwt, schedule.report.spec);
    const data: Record<string, unknown> = {};
    if (body.cron !== undefined) {
      data.cron = body.cron;
      // Re-anchor the next fire to the NEW cron; otherwise the old nextRunAt
      // would still govern the next delivery.
      data.nextRunAt = computeNextRun(body.cron, new Date());
    }
    if(body.isActive!==undefined&&typeof body.isActive!=='boolean'||body.format!==undefined&&!['xlsx','csv'].includes(body.format))return unprocessable(reply,req.id,['Check format and schedule status.']);
    if (body.recipients !== undefined||body.isActive===true){
      const addresses=body.recipients??schedule.recipients;
      if(!Array.isArray(addresses)||addresses.some(item=>typeof item!=='string'))return unprocessable(reply,req.id,['Choose verified recipients.']);
      const recipients=await verifiedRecipients({tenantId:jwt.tenantId,report:schedule.report,recipients:addresses},schedule.report.spec);
      if(!recipients)return unprocessable(reply,req.id,['Check verified recipients and report access.']);
      data.recipients=recipients;
      data.lastRunAt=null;
      data.lastError=null;
      if(!body.cron)data.nextRunAt=computeNextRun(schedule.cron,new Date());
    }
    if (body.format !== undefined) data.format = body.format;
    if (body.subject !== undefined) data.subject = body.subject;
    if (body.isActive !== undefined) data.isActive = body.isActive;

    const result = await prisma.biReportSchedule.updateMany({
      where: { id: scheduleId, tenantId: jwt.tenantId, report: { ownerId: jwt.sub, tenantId: jwt.tenantId } },
      data,
    });
    if (result.count === 0) return notFound(reply, req.id);
    const updated = await prisma.biReportSchedule.findFirst({ where: { id: scheduleId, tenantId: jwt.tenantId } });
    return reply.send({ success: true, data: updated });
  });

  app.delete('/api/v1/bi/schedules/:scheduleId', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { scheduleId } = req.params as { scheduleId: string };
    const result = await prisma.biReportSchedule.deleteMany({
      where: { id: scheduleId, tenantId: jwt.tenantId, report: { ownerId: jwt.sub, tenantId: jwt.tenantId } },
    });
    if (result.count === 0) return notFound(reply, req.id);
    return reply.send({ success: true });
  });

  // Run convenience: validate spec, then pass through to analytics-service.
  // Fail-open — if analytics is unavailable, return empty rows + analyticsAvailable=false.
  app.post('/api/v1/bi/reports/:id/run', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const report = await prisma.biSavedReport.findFirst({
      where: { id, tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] },
    });
    if (!report) return notFound(reply, req.id);

    const validation = validateReportSpec(report.spec);
    if (!validation.valid) return unprocessable(reply, req.id, validation.errors);
    authorizeReport(jwt, validation.spec);

    const result = await runReportSpec(jwt.tenantId, validation.spec, req.headers.authorization);

    audit
      .log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_executed', reportId: id, reportName: report.name })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));

    return reply.send({
      success: true,
      data: {
        ...result,
        columns: result?.columns ?? [],
        rows: result?.rows ?? [],
        analyticsAvailable: result !== null,
      },
    });
  });

  // Run an ad-hoc spec without saving it.
  app.post('/api/v1/bi/reports/run', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const body = req.body as { spec?: unknown };
    const validation = validateReportSpec(body.spec);
    if (!validation.valid) return unprocessable(reply, req.id, validation.errors);
    authorizeReport(jwt, validation.spec);

    const result = await runReportSpec(jwt.tenantId, validation.spec, req.headers.authorization);
    return reply.send({
      success: true,
      data: {
        ...result,
        columns: result?.columns ?? [],
        rows: result?.rows ?? [],
        analyticsAvailable: result !== null,
      },
    });
  });

  // ─── Dashboards ──────────────────────────────────────────────────────────────

  function visibleDashboard<T extends { ownerId: string; scheduleEmail: string | null; scheduleCron: string | null;
    lastRunAt: Date | null; lastRunError: string | null; lastRunWidgets: number | null; nextRunAt: Date | null }>(row: T, actor: string) {
    const { scheduleEmail, scheduleCron, nextRunAt, lastRunAt, lastRunError, lastRunWidgets, ...dashboard } = row;
    return actor === row.ownerId
      ? { ...dashboard, scheduleCron, nextRunAt, lastRunAt, lastRunError, lastRunWidgets }
      : dashboard;
  }

  // List: own dashboards + tenant-shared.
  app.get('/api/v1/bi/dashboards', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const dashboards = await prisma.biDashboard.findMany({
      where: { tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] },
      include: { _count: { select: { widgets: { where: { tenantId: jwt.tenantId } } } } },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });
    return reply.send({ success: true, data: dashboards.map(d => visibleDashboard(d, jwt.sub)) });
  });

  // Get one, with its widgets.
  app.get('/api/v1/bi/dashboards/:id', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const dashboard = await prisma.biDashboard.findFirst({
      where: { id, tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] },
      include: { widgets: { where: { tenantId: jwt.tenantId }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] } },
    });
    if (!dashboard) return notFound(reply, req.id);
    // Resolve legacy widgets at read time without rewriting customer definitions.
    for (const widget of dashboard.widgets) {
      authorizeReport(jwt, widget.spec);
      const spec = widget.spec;
      if (spec && typeof spec === 'object' && !Array.isArray(spec) &&
          spec.dataset === 'deals' && spec.perRecord === undefined) {
        widget.spec = { ...spec, perRecord: true };
      }
    }
    return reply.send({ success: true, data: visibleDashboard(dashboard, jwt.sub) });
  });

  app.get('/api/v1/bi/dashboards/:id/export', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const dashboard = await prisma.biDashboard.findFirst({
      where: { id, tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] },
      include: { widgets: { where: { tenantId: jwt.tenantId }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] } },
    });
    if (!dashboard) return notFound(reply, req.id);
    if (!dashboard.widgets.length) return unprocessable(reply, req.id, ['Add widgets before exporting']);
    for (const widget of dashboard.widgets) authorizeReport(jwt, widget.spec);
    const sheets = [];
    for (const widget of dashboard.widgets) {
      const spec = dashboardSpec(widget.spec);
      const result = await runReportSpec(jwt.tenantId, spec, req.headers.authorization);
      if (!Array.isArray(result?.rows) || !Array.isArray(result.columns) || !result.columns.length || result.truncated) {
        return reply.code(502).send({ success: false, error: { code: 'ANALYTICS_UNAVAILABLE',
          message: 'One or more widgets could not be exported. Check filters and access.', requestId: req.id } });
      }
      sheets.push({ title: widget.title, measures: spec.measures, columns: result.columns as ExportColumn[], rows: result.rows });
    }
    const workbook = dashboardWorkbook(sheets);
    await audit.log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_exported', reportId: id,
      reportName: dashboard.name, format: 'xlsx', metadata: { kind: 'dashboard', widgets: sheets.length } });
    return reply.header('Cache-Control', 'private, no-store')
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', 'attachment; filename="dashboard.xlsx"').send(workbook);
  });

  app.post('/api/v1/bi/dashboards', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const body = (req.body ?? {}) as { name?: string; description?: string; isShared?: boolean; layout?: unknown };
    if (typeof body.name !== 'string' || body.name.trim().length === 0) {
      return unprocessable(reply, req.id, ['name is required']);
    }
    if (body.isShared !== undefined && typeof body.isShared !== 'boolean') return unprocessable(reply, req.id, ['isShared must be boolean']);
    const dashboard = await prisma.biDashboard.create({
      data: {
        tenantId: jwt.tenantId,
        ownerId: jwt.sub,
        name: body.name,
        description: body.description,
        isShared: body.isShared ?? false,
        ...(body.layout !== undefined ? { layout: body.layout as Prisma.InputJsonValue } : {}),
      },
    });
    return reply.code(201).send({ success: true, data: visibleDashboard(dashboard, jwt.sub) });
  });

  app.patch('/api/v1/bi/dashboards/:id', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { name?: string; description?: string | null; isShared?: boolean; layout?: unknown; scheduleCron?: string | null };

    const existing = await prisma.biDashboard.findFirst({ where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub } });
    if (!existing) return notFound(reply, req.id);

    if (body.isShared !== undefined && typeof body.isShared !== 'boolean') return unprocessable(reply, req.id, ['isShared must be boolean']);
    const widgets = await prisma.biDashboardWidget.findMany({ where: { tenantId: jwt.tenantId, dashboardId: id }, select: { spec: true } });
    for (const widget of widgets) authorizeReport(jwt, widget.spec);
    const { scheduleCron } = body;
    if (scheduleCron !== undefined && scheduleCron !== null && (!widgets.length || !jwt.email ||
        typeof scheduleCron !== 'string' || !['0 8 * * *', '0 8 * * 1'].includes(scheduleCron))) {
      return unprocessable(reply, req.id, ['Choose a daily or weekly schedule for a non-empty dashboard']);
    }
    const dashboard = await prisma.biDashboard.update({
      where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub },
      data: {
        ...(scheduleCron !== undefined ? {
          scheduleCron, scheduleEmail: scheduleCron ? jwt.email : null,
          nextRunAt: scheduleCron ? computeNextRun(scheduleCron, new Date()) : null,
        } : {}),
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.isShared !== undefined ? { isShared: body.isShared } : {}),
        ...(body.layout !== undefined ? { layout: body.layout as Prisma.InputJsonValue } : {}),
      },
      include: { widgets: { where: { tenantId: jwt.tenantId }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] } },
    });
    if (scheduleCron !== undefined) {
      await audit.log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_scheduled',
        reportId: id, reportName: dashboard.name, metadata: { kind: 'dashboard', scheduleCron } });
    }
    return reply.send({ success: true, data: visibleDashboard(dashboard, jwt.sub) });
  });

  app.delete('/api/v1/bi/dashboards/:id', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const existing = await prisma.biDashboard.findFirst({ where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub } });
    const result = await prisma.biDashboard.deleteMany({ where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub } });
    if (result.count === 0) return notFound(reply, req.id);
    audit
      .log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_deleted', reportId: id, reportName: existing?.name ?? id, metadata: { kind: 'dashboard' } })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));
    return reply.send({ success: true });
  });

  // ─── Dashboard widgets ───────────────────────────────────────────────────────

  // Owner-only helper: confirm the dashboard belongs to the caller.
  async function ownedDashboard(tenantId: string, ownerId: string, dashboardId: string) {
    return prisma.biDashboard.findFirst({ where: { id: dashboardId, tenantId, ownerId } });
  }

  app.post('/api/v1/bi/dashboards/:id/widgets', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const dash = await ownedDashboard(jwt.tenantId, jwt.sub, id);
    if (!dash) return notFound(reply, req.id);

    const body = (req.body ?? {}) as {
      title?: string;
      chartType?: string;
      spec?: unknown;
      position?: unknown;
      sortOrder?: number;
      updatedAt?: string;
    };
    const invalid = widgetInputError(body);
    if (invalid) return unprocessable(reply, req.id, [invalid]);
    if (typeof body.title !== 'string' || body.title.trim().length === 0) {
      return unprocessable(reply, req.id, ['title is required']);
    }
    if (!isValidChartType(body.chartType)) {
      return unprocessable(reply, req.id, ['chartType must be one of: bar, line, area, pie, table, kpi, funnel']);
    }
    const validation = validateReportSpec(body.spec);
    if (!validation.valid) return unprocessable(reply, req.id, validation.errors);
    authorizeReport(jwt, validation.spec);

    const widget = await prisma.biDashboardWidget.create({
      data: {
        tenantId: jwt.tenantId,
        dashboardId: id,
        title: body.title,
        chartType: body.chartType,
        spec: validation.spec as unknown as Prisma.InputJsonValue,
        position: (body.position ?? {}) as Prisma.InputJsonValue,
        sortOrder: typeof body.sortOrder === 'number' ? body.sortOrder : 0,
      },
    });
    return reply.code(201).send({ success: true, data: widget });
  });

  app.patch('/api/v1/bi/dashboards/:id/widgets/:widgetId', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id, widgetId } = req.params as { id: string; widgetId: string };
    const dash = await ownedDashboard(jwt.tenantId, jwt.sub, id);
    if (!dash) return notFound(reply, req.id);

    const existing = await prisma.biDashboardWidget.findFirst({
      where: { id: widgetId, tenantId: jwt.tenantId, dashboardId: id },
    });
    if (!existing) return notFound(reply, req.id);

    const body = (req.body ?? {}) as {
      title?: string;
      chartType?: string;
      spec?: unknown;
      position?: unknown;
      sortOrder?: number;
      updatedAt?: string;
    };
    const invalid = widgetInputError(body);
    if (invalid) return unprocessable(reply, req.id, [invalid]);

    if (body.chartType !== undefined && !isValidChartType(body.chartType)) {
      return unprocessable(reply, req.id, ['chartType must be one of: bar, line, area, pie, table, kpi, funnel']);
    }
    let specJson: Prisma.InputJsonValue | undefined;
    if (body.spec !== undefined) {
      const validation = validateReportSpec(body.spec);
      if (!validation.valid) return unprocessable(reply, req.id, validation.errors);
      authorizeReport(jwt, validation.spec);
      specJson = validation.spec as unknown as Prisma.InputJsonValue;
    }

    authorizeReport(jwt, existing.spec);
    const widget = await prisma.biDashboardWidget.update({
      where: { id: widgetId, tenantId: jwt.tenantId, dashboardId: id,
        ...(body.updatedAt ? { updatedAt: new Date(body.updatedAt) } : {}) },
      data: {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.chartType !== undefined ? { chartType: body.chartType } : {}),
        ...(specJson !== undefined ? { spec: specJson } : {}),
        ...(body.position !== undefined ? { position: body.position as Prisma.InputJsonValue } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
      },
    }).catch((err: unknown) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') return null;
      throw err;
    });
    if (!widget) return reply.code(409).send({ success: false, error: { code: 'CONFLICT',
      message: 'This widget changed. Reopen it to review the latest version.', requestId: req.id } });
    return reply.send({ success: true, data: widget });
  });

  app.delete('/api/v1/bi/dashboards/:id/widgets/:widgetId', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id, widgetId } = req.params as { id: string; widgetId: string };
    const dash = await ownedDashboard(jwt.tenantId, jwt.sub, id);
    if (!dash) return notFound(reply, req.id);

    const result = await prisma.biDashboardWidget.deleteMany({
      where: { id: widgetId, tenantId: jwt.tenantId, dashboardId: id },
    });
    if (result.count === 0) return notFound(reply, req.id);
    return reply.send({ success: true });
  });

  // Reorder widgets in one call.
  app.put('/api/v1/bi/dashboards/:id/widgets/reorder', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const dash = await ownedDashboard(jwt.tenantId, jwt.sub, id);
    if (!dash) return notFound(reply, req.id);

    const { order } = (req.body ?? {}) as { order?: Array<{ id: string; sortOrder: number; updatedAt?: string }> };
    if (!Array.isArray(order) || !order.length ||
        order.some((item, index) => !item || typeof item.id !== 'string' || !item.id || item.sortOrder !== index ||
          (item.updatedAt !== undefined && (typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt))))) ||
        new Set(order.map(item => item.id)).size !== order.length) {
      return unprocessable(reply, req.id, ['Send each widget once in display order']);
    }

    const conflict = new Error('Widgets changed. Refresh the dashboard and try again.');
    try {
      await prisma.$transaction(async tx => {
        const scope = { tenantId: jwt.tenantId, dashboardId: id };
        const widgets = await tx.biDashboardWidget.findMany({ where: scope, select: { spec: true } });
        if (widgets.length !== order.length) throw conflict;
        for (const widget of widgets) authorizeReport(jwt, widget.spec);
        // Use a stable locking order even when two users choose opposite layouts.
        for (const item of [...order].sort((a, b) => a.id.localeCompare(b.id))) {
          const result = await tx.biDashboardWidget.updateMany({
            where: { ...scope, id: item.id, ...(item.updatedAt ? { updatedAt: new Date(item.updatedAt) } : {}) },
            data: { sortOrder: item.sortOrder },
          });
          if (result.count !== 1) throw conflict;
        }
      });
    } catch (error) {
      if (error !== conflict) throw error;
      return reply.code(409).send({ success: false, error: { code: 'CONFLICT', message: conflict.message, requestId: req.id } });
    }
    return reply.send({ success: true });
  });
}
