import { isValidCron } from '../lib/schedule-runner.js';
import { verifiedRecipients,type Actor } from '../lib/report-audience.js';
import { readSalesPerformance } from '../lib/sales-performance.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { createReportsService } from '../services/reports.service.js';
import type { ReportingPrisma } from '../prisma.js';
import { createReportAuditLogger } from '../lib/audit-logger.js';

const ReportBody = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  category: z.string().min(1),
  datasource: z.string().min(1),
  querySpec: z.record(z.string(), z.unknown()),
  isShared: z.boolean().optional(),
});
const ScheduleBody = z.object({
  cron: z.string().refine(isValidCron),
  format: z.enum(['xlsx', 'csv']).default('xlsx'),
  recipients: z.array(z.string().trim().email()).min(1).max(100),
});
const Id = z.object({ id: z.string().min(1) });

export async function registerReportsRoutes(
  app: FastifyInstance,
  reports: ReturnType<typeof createReportsService>,
  prisma: ReportingPrisma
): Promise<void> {
  const audit = createReportAuditLogger(prisma);
  app.get('/api/v1/reports/templates', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
    const query = z.object({ category: z.string().optional() }).parse(request.query);
    return reply.send({ success: true, data: reports.listTemplates(query.category) });
  });

  app.get('/api/v1/report-definitions', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const query = z.object({ category: z.string().optional() }).parse(request.query);
    return reply.send({ success: true, data: await reports.listCustomReports(tenantId, (request as unknown as {user:Actor}).user.sub,query.category) });
  });

  app.post('/api/v1/report-definitions', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const user = (request as unknown as { user: Actor & { tenantId: string } }).user;
    const body = ReportBody.parse(request.body);
    return reply.code(201).send({ success: true, data: await reports.saveReport(user.tenantId, user.sub, body) });
  });

  app.get('/api/v1/report-definitions/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = Id.parse(request.params);
    const data = await reports.getReport(tenantId, id);
    if (!data || (!data.isShared && data.ownerId !== (request as unknown as {user:Actor}).user.sub)) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Report not found', requestId: request.id } });
    return reply.send({ success: true, data });
  });

  app.delete('/api/v1/report-definitions/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const user = (request as unknown as { user: Actor & { tenantId: string } }).user;
    const { id } = Id.parse(request.params);
    const existing = await reports.getReport(user.tenantId, id);
    if(existing?.ownerId!==user.sub)return reply.code(404).send({success:false,error:'Report unavailable'});
    const data = await reports.deleteReport(user.tenantId, id,user.sub);
    audit
      .log({ tenantId: user.tenantId, userId: user.sub, action: 'report_deleted', reportId: id, reportName: existing?.name ?? id })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));
    return reply.send({ success: true, data });
  });

  app.post('/api/v1/report-definitions/:id/run', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
    const user = (request as unknown as { user: Actor & { tenantId: string } }).user;
    const { id } = Id.parse(request.params);
    const params = z.record(z.string(), z.unknown()).default({}).parse(request.body ?? {});
    const data = await reports.runReport(user.tenantId, id, params, user);
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Report not found', requestId: request.id } });
    const report = await reports.getReport(user.tenantId, id);
    audit
      .log({ tenantId: user.tenantId, userId: user.sub, action: 'report_executed', reportId: id, reportName: report?.name ?? id })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));
    return reply.send({ success: true, data });
  });

  app.post('/api/v1/report-definitions/:id/export', { preHandler: [requirePermission(PERMISSIONS.SETTINGS.READ), requirePermission(PERMISSIONS.ANALYTICS.EXPORT)] }, async (request, reply) => {
    const user = (request as unknown as { user: Actor & { tenantId: string } }).user;
    const { id } = Id.parse(request.params);
    const params = z.record(z.string(), z.unknown()).default({}).parse(request.body ?? {});
    const data = await reports.exportXlsx(user.tenantId, id, params, user);
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Report not found', requestId: request.id } });
    const report = await reports.getReport(user.tenantId, id);
    audit
      .log({ tenantId: user.tenantId, userId: user.sub, action: 'report_exported', reportId: id, reportName: report?.name ?? id, format: 'xlsx' })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));
    return reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(data);
  });

  app.get('/api/v1/report-definitions/:id/schedules', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = Id.parse(request.params);
    return reply.send({ success: true, data: await reports.listSchedules(tenantId, id,(request as unknown as {user:Actor}).user.sub) });
  });

  app.post('/api/v1/report-definitions/:id/schedules', { preHandler: [requirePermission(PERMISSIONS.SETTINGS.UPDATE),requirePermission(PERMISSIONS.SETTINGS.READ),requirePermission(PERMISSIONS.ANALYTICS.READ),requirePermission(PERMISSIONS.ANALYTICS.EXPORT)] }, async (request, reply) => {
    const user = (request as unknown as { user: Actor & { tenantId: string } }).user;
    const { id } = Id.parse(request.params);
    const body = ScheduleBody.parse(request.body);
    const report = await reports.getReport(user.tenantId, id);
    if(!report||report.ownerId!==user.sub)return reply.code(404).send({success:false,error:'Report unavailable'});
    const recipients=await verifiedRecipients({tenantId:user.tenantId,report,recipients:body.recipients});
    if(!recipients)return reply.code(422).send({success:false,error:'Check verified recipients and report access'});
    const schedule = await reports.createSchedule(user.tenantId, id,{...body,recipients});
    audit
      .log({ tenantId: user.tenantId, userId: user.sub, action: 'report_scheduled', reportId: id, reportName: report?.name ?? id, format: body.format })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));
    return reply.code(201).send({ success: true, data: schedule });
  });

  app.delete('/api/v1/report-definitions/schedules/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = Id.parse(request.params);
    return reply.send({ success: true, data: await reports.deleteSchedule(tenantId, id,(request as unknown as {user:Actor}).user.sub) });
  });

  app.get('/api/v1/reports/performance', { preHandler: requirePermission(PERMISSIONS.DEALS.READ) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    if (!request.headers.authorization) return reply.code(401).send({ success: false });
    const day = z.string().date().optional();
    const query = z.object({
      dateFrom: day, dateTo: day, user: z.string().optional(), stage: z.string().optional(),
      currency: z.string().optional(), search: z.string().optional(),
    }).strict().refine(({ dateFrom, dateTo }) => !dateFrom || !dateTo || dateFrom <= dateTo).safeParse(request.query);
    if (!query.success) return reply.code(400).send({ success: false, error: 'Unsupported sales report filter' });
    try {
      const data = await readSalesPerformance(tenantId, request.headers.authorization, query.data);
      return reply.send({ success: true, data });
    } catch (error) {
      const status = (error as { status?: number }).status;
      return reply.code(status === 401 || status === 403 ? status : 502).send({ success: false, error: 'Sales report unavailable' });
    }
  });

  app.get('/api/v1/reports/manager', {
    preHandler: [requirePermission(PERMISSIONS.REPORTS.READ + ':team'), requirePermission(PERMISSIONS.DEALS.READ + ':team')],
  }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const auth = request.headers.authorization;
    if (!auth) return reply.code(401).send({ success: false });
    const query = z.object({ period: z.string().regex(/^20\d{2}(?:-(?:Q[1-4]|0[1-9]|1[0-2]))?$/).optional() }).strict().safeParse(request.query);
    if (!query.success) return reply.code(400).send({ success: false, error: 'Invalid period' });
    try {
      const data = await reports.getManagerReport(tenantId, auth, query.data.period);
      return reply.header('Cache-Control', 'private, no-store').send({ success: true, data });
    } catch (error) {
      const status = (error as { status?: number }).status;
      return reply.code(status === 401 || status === 403 ? status : 503).send({ success: false, error: 'Team report unavailable' });
    }
  });
}
