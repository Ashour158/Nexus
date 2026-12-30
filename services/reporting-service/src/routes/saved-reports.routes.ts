import { withDeliveryStatus } from '../lib/report-delivery.js';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { PERMISSIONS, requirePermission, checkPermission } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import { Prisma } from '../../../../node_modules/.prisma/reporting-client/index.js';
import type { ReportingPrisma } from '../prisma.js';
import { toCsv, toXlsx } from '../lib/bi-export.js';
import { verifiedRecipients } from '../lib/report-audience.js';
import { computeNextRun,isValidCron,loadScheduledDownload } from '../lib/schedule-runner.js';
import { executeReport } from '../lib/report-engine.js';
import { createReportAuditLogger } from '../lib/audit-logger.js';

// AUTHZ: match sibling reports.routes.ts — SETTINGS.READ for reads/run/export,
// SETTINGS.UPDATE for mutations. Layers on top of the global jwtVerify preHandler.
const READ = { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) };
const WRITE = { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) };

const definition = z.object({
      name:z.string().trim().min(1).max(160),
      objectType:z.string().regex(/^(?:deals|leads|contacts|activities|accounts|pipeline_analytics|revenue_analytics|custom:[a-zA-Z0-9_-]{1,128})$/),
      columns:z.array(z.string().trim().min(1).max(128)).min(1).max(100),
      filters:z.array(z.object({
        field:z.string().trim().min(1).max(128),
        operator:z.enum(['eq','neq','gt','lt','gte','lte','contains','in','isNull','isNotNull']),
        value:z.unknown().optional(),
      })).max(100).default([]),
      groupBy:z.string().trim().min(1).max(128).optional(),
      sortBy:z.string().trim().min(1).max(128).optional(),
      sortDir:z.enum(['asc','desc']).optional(),
      isShared:z.boolean().optional(),
      folderId:z.string().max(160).optional(),
      description:z.string().max(2000).optional(),
    });

const updates=definition.omit({objectType:true,filters:true}).partial().extend({
  filters:definition.shape.filters.removeDefault().optional(),
  description:definition.shape.description.nullable(),
  groupBy:definition.shape.groupBy.nullable(),
  folderId:definition.shape.folderId.nullable(),
}).strict();

export async function registerSavedReportsRoutes(app: FastifyInstance, prisma: ReportingPrisma): Promise<void> {
  const audit = createReportAuditLogger(prisma);
  app.get('/api/v1/saved-reports/deliveries/:id', {
    preHandler: [requirePermission(PERMISSIONS.ANALYTICS.READ), requirePermission(PERMISSIONS.ANALYTICS.EXPORT)],
  }, async (req, reply) => {
    const jwt = (req as unknown as {user:JwtPayload}).user;
    const { id } = req.params as { id:string };
    const { model, run, format } = req.query as { model:'saved'|'bi'|'definition'; run:string; format:string };
    reply.header('Cache-Control', 'private, no-store');
    if (format !== 'csv' && format !== 'xlsx') return reply.code(400).send({ success:false });
    const result = await loadScheduledDownload(prisma, jwt.tenantId, jwt.sub, model, id, run)
      .catch(() => null);
    if (!result) return reply.code(403).send({ success:false, error:'Report unavailable or link expired' });
    const file = format === 'csv' ? toCsv(result.columns, result.rows) : toXlsx(result.columns, result.rows);
    await audit.log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_exported',
      reportId: result.reportId, reportName: result.reportName, format,
      metadata: { scheduleId:id, run, rowCount:result.rows.length } });
    reply.header('Content-Type', format === 'csv' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    reply.header('Content-Disposition', 'attachment; filename="scheduled-report.' + format + '"');
    return reply.send(file);
  });

  app.get('/api/v1/saved-reports', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { folderId, isShared } = req.query as { folderId?: string; isShared?: string };
    const reports = await prisma.savedReport.findMany({
      where: {
        tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }],
        ...(folderId ? { folderId } : {}),
        ...(isShared === 'true' ? { isShared: true } : {}),
      },
      orderBy: { updatedAt: 'desc' },
    });
    return reply.send({ success: true, data: reports });
  });

  app.get('/api/v1/saved-reports/:id', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const report = await prisma.savedReport.findFirst({ where: { id, tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] } });
    if (!report) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: req.id } });
    return reply.send({ success: true, data: report });
  });

  app.post('/api/v1/saved-reports', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const parsed = definition.safeParse(req.body);
    if (!parsed.success) return reply.code(422).send({success:false,error:'Invalid report fields or source'});
    const body = parsed.data;

    const report = await prisma.savedReport.create({
      data: {
        tenantId: jwt.tenantId,
        name: body.name,
        description: body.description,
        objectType: body.objectType,
        columns: body.columns as Prisma.InputJsonValue,
        filters: (body.filters ?? []) as Prisma.InputJsonValue,
        groupBy: body.groupBy,
        sortBy: body.sortBy ?? 'createdAt',
        sortDir: body.sortDir ?? 'desc',
        isShared: body.isShared ?? false,
        ownerId: jwt.sub,
        folderId: body.folderId,
      },
    });
    return reply.code(201).send({ success: true, data: report });
  });

  app.patch('/api/v1/saved-reports/:id', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const parsed = updates.safeParse(req.body);
    if (!parsed.success || !Object.keys(parsed.data).length) return reply.code(422).send({success:false,error:'Invalid report fields'});
    const body=parsed.data;

    await prisma.savedReport.updateMany({
      where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.columns !== undefined ? { columns: body.columns as Prisma.InputJsonValue } : {}),
        ...(body.filters !== undefined ? { filters: body.filters as Prisma.InputJsonValue } : {}),
        ...(body.groupBy !== undefined ? { groupBy: body.groupBy } : {}),
        ...(body.sortBy !== undefined ? { sortBy: body.sortBy } : {}),
        ...(body.sortDir !== undefined ? { sortDir: body.sortDir } : {}),
        ...(body.isShared !== undefined ? { isShared: body.isShared } : {}),
        ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
      },
    });
    const report = await prisma.savedReport.findFirst({ where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub } });
    if(!report)return reply.code(404).send({success:false,error:'Report unavailable'});
    return reply.send({ success: true, data: report });
  });

  app.delete('/api/v1/saved-reports/:id', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const existing = await prisma.savedReport.findFirst({ where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub } });
    if (!existing) return reply.code(404).send({success:false,error:'Report unavailable'});
    await prisma.savedReport.deleteMany({ where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub } });
    if (existing) {
      audit
        .log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_deleted', reportId: id, reportName: existing.name })
        .catch((err) => app.log.warn({ err }, 'audit log failed'));
    }
    return reply.send({ success: true });
  });

  app.post('/api/v1/saved-reports/:id/run', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const auth = req.headers.authorization ?? '';
    const { id } = req.params as { id: string };
    const page=z.object({limit:z.coerce.number().int().min(1).max(2000).default(500),offset:z.coerce.number().int().min(0).max(10000).default(0)}).safeParse(req.query);
    if(!page.success)return reply.code(400).send({success:false,error:'Invalid report page'});
    const {limit,offset}=page.data;

    const report = await prisma.savedReport.findFirst({ where: { id, tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] } });
    if (!report) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: req.id } });

    const result = await executeReport(prisma, jwt.tenantId, {
      objectType: report.objectType as 'deals',
      columns: report.columns as string[],
      filters: (report.filters as never) ?? [],
      groupBy: report.groupBy ?? undefined,
      sortBy: report.sortBy ?? undefined,
      sortDir: (report.sortDir ?? 'desc') as 'desc',
      limit: Number(limit),
      offset: Number(offset),
    }, { authorization: auth, audience: [{ sub: jwt.sub, permissions: jwt.permissions ?? [], roles: jwt.roles ?? [] }] });

    audit
      .log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_executed', reportId: id, reportName: report.name })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));

    return reply.send({ success: true, data: { rows: result.rows, total: result.total } });
  });

  app.get('/api/v1/saved-reports/:id/export', { preHandler: [READ.preHandler, requirePermission(PERMISSIONS.ANALYTICS.EXPORT)] }, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const auth = req.headers.authorization ?? '';
    const { id } = req.params as { id: string };
    const report = await prisma.savedReport.findFirst({ where: { id, tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] } });
    if (!report) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: req.id } });

    const result = await executeReport(prisma, jwt.tenantId, {
      objectType: report.objectType as 'deals',
      columns: report.columns as string[],
      filters: (report.filters as never) ?? [],
      groupBy: report.groupBy ?? undefined, sortBy: report.sortBy, sortDir: report.sortDir as 'asc' | 'desc',
      limit: 2000,
      offset: 0,
    }, { authorization: auth, audience: [{ sub: jwt.sub, permissions: jwt.permissions ?? [], roles: jwt.roles ?? [] }] });

    if (result.total > result.rows.length) return reply.code(422).send({ success: false, error: 'Report exceeds 2,000 rows. Narrow the filter.' });
    const format = (req.query as { format?: string }).format ?? 'csv';
    if (format !== 'csv' && format !== 'xlsx') return reply.code(400).send({ success: false, error: 'Unsupported format' });
    const columns = (report.columns as string[]).map(key => ({ key, label: key }));
    const file = format === 'csv' ? toCsv(columns, result.rows) : toXlsx(columns, result.rows);
    await audit.log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_exported', reportId: id, reportName: report.name,
      format, metadata: { rowCount: result.rows.length } });
    reply.header('Content-Type', format === 'csv' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    reply.header('Content-Disposition', 'attachment; filename="report-' + encodeURIComponent(id) + '.' + format + '"');
    return reply.send(file);
  });

  app.get('/api/v1/saved-reports/custom-groups/:moduleId', {
    preHandler:[requirePermission(PERMISSIONS.DATA.READ),requirePermission(PERMISSIONS.ANALYTICS.READ)],
  }, async (request,reply) => {
    const jwt = (request as unknown as {user:JwtPayload}).user;
    const params = z.object({moduleId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)}).parse(request.params);
    const { field, format } = z.object({
      field:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,59}$/).refine(value => value !== 'count'),
      format:z.enum(['json','csv']).default('json'),
    }).strict().parse(request.query);
    if (format === 'csv' && !checkPermission(jwt.permissions ?? [], PERMISSIONS.ANALYTICS.EXPORT)) {
      return reply.code(403).send({ success:false });
    }
    const columns = [field,'count'];
    const result = await executeReport(prisma,jwt.tenantId,{
      objectType:'custom:' + params.moduleId as `custom:${string}`,columns,groupBy:field,filters:[],sortBy:field,sortDir:'asc',limit:2000,
    },{authorization:request.headers.authorization});
    reply.header('Cache-Control','private, no-store');
    if (result.total !== result.rows.length) return reply.code(422).send({ success:false, error:'More than 2,000 groups.' });
    if (format==='json') return reply.send({success:true,data:{ ...result, asOf:new Date().toISOString() }});
    await audit.log({tenantId:jwt.tenantId,userId:jwt.sub,action:'report_exported',
      reportId:params.moduleId,reportName:'Custom module groups',format,metadata:{field,rowCount:result.rows.length}});
    reply.header('Content-Type','text/csv').header('Content-Disposition','attachment; filename="groups.csv"');
    return reply.send(toCsv(columns.map(key=>({key,label:key})),result.rows));
  });

  app.post('/api/v1/saved-reports/run', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const auth = req.headers.authorization ?? '';
    const body = req.body as {
      objectType: string;
      columns: string[];
      filters?: unknown[];
      groupBy?: string;
      sortBy?: string;
      sortDir?: string;
      limit?: number;
      offset?: number;
    };
    const result = await executeReport(prisma, jwt.tenantId, {
      objectType: body.objectType as 'deals',
      columns: body.columns,
      filters: (body.filters ?? []) as never,
      groupBy: body.groupBy,
      sortBy: body.sortBy,
      sortDir: (body.sortDir ?? 'desc') as 'desc',
      limit: body.limit ?? 500,
      offset: body.offset ?? 0,
    }, { authorization: auth, audience: [{ sub: jwt.sub, permissions: jwt.permissions ?? [], roles: jwt.roles ?? [] }] });
    return reply.send({ success: true, data: { rows: result.rows, total: result.total } });
  });

  app.get('/api/v1/report-folders', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const folders = await prisma.reportFolder.findMany({
      where: { tenantId: jwt.tenantId },
      include: { reports: { where: { tenantId: jwt.tenantId, OR: [{ ownerId: jwt.sub }, { isShared: true }] }, select: { id: true, name: true } } },
    });
    return reply.send({ success: true, data: folders });
  });

  app.post('/api/v1/report-folders', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { name } = req.body as { name: string };
    const folder = await prisma.reportFolder.create({
      data: { tenantId: jwt.tenantId, name, ownerId: jwt.sub },
    });
    return reply.code(201).send({ success: true, data: folder });
  });

  app.get('/api/v1/saved-reports/:id/schedules', READ, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const found = await prisma.savedReport.findFirst({
      where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub },
    });
    if (!found) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: req.id } });
    const schedules = await prisma.reportSchedule.findMany({
      take:500,where:{tenantId:jwt.tenantId,reportId:id},orderBy:{createdAt:'desc'} });
    return reply.send({ success: true, data: await withDeliveryStatus(jwt.tenantId, 'saved', schedules) });
  });

  app.post('/api/v1/saved-reports/:id/schedules', {preHandler:[WRITE.preHandler,READ.preHandler,
    requirePermission(PERMISSIONS.ANALYTICS.READ),requirePermission(PERMISSIONS.ANALYTICS.EXPORT)]}, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { id } = req.params as { id: string };
    const existing = await prisma.savedReport.findFirst({
      where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub },
    });
    if (!existing) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: req.id } });

    const input = z.object({
      cronExpr:z.string().trim().refine(isValidCron),
      recipients:z.array(z.string().trim().email()).min(1).max(100),
      format:z.enum(['csv','xlsx']).default('csv'),
      subject:z.string().trim().min(1).max(150).regex(/^[^\r\n]+$/).optional(),
    }).strict().safeParse(req.body);
    if(!input.success||existing.objectType.startsWith('custom:'))return reply.code(422).send({success:false,error:'Invalid or unsupported report schedule'});
    const body=input.data;
    const recipients=await verifiedRecipients({tenantId:jwt.tenantId,report:existing,recipients:body.recipients});
    if(!recipients)return reply.code(422).send({success:false,error:'Check verified recipients and report access'});
    const nextRunAt=computeNextRun(body.cronExpr,new Date());

    const schedule = await prisma.reportSchedule.create({
      data: {
        tenantId: jwt.tenantId,
        reportId: id,
        cron: body.cronExpr,
        recipients,
        format: body.format ?? 'csv',
        subject: body.subject,
        nextRunAt,
      },
    });
    audit
      .log({ tenantId: jwt.tenantId, userId: jwt.sub, action: 'report_scheduled', reportId: id, reportName: existing.name, format: body.format ?? 'csv' })
      .catch((err) => app.log.warn({ err }, 'audit log failed'));
    return reply.code(201).send({ success: true, data: schedule });
  });

  app.delete('/api/v1/saved-reports/schedules/:scheduleId', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { scheduleId } = req.params as { scheduleId: string };
    const deleted=await prisma.reportSchedule.deleteMany({
      where: { id: scheduleId, tenantId: jwt.tenantId, report: { ownerId: jwt.sub,tenantId:jwt.tenantId } },
    });
    if(!deleted.count)return reply.code(404).send({success:false,error:'Schedule unavailable'});
    return reply.send({ success: true });
  });
}
