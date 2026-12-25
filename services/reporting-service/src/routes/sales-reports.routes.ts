import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { liveSales } from '../lib/crm-read/live.js';
import { checkPermission, PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import type { ReportingPrisma } from '../prisma.js';
import { createReportAuditLogger } from '../lib/audit-logger.js';
import { executorFor, getCrmReadPool, SALES_REPORTS, getSalesReport } from '../lib/crm-read/index.js';
import { toSalesCsv, toSalesWorkbook } from '../lib/crm-read/export.js';
import type { SalesReportParams } from '../lib/crm-read/types.js';

/**
 * Sales reporting API, computed by SQL over the CRM domain tables.
 *
 * Reads are ANALYTICS.READ; exports are ANALYTICS.EXPORT and are audited.
 * Every query is tenant-scoped from the verified JWT - never from a header or a
 * query parameter - and every value travels as a bind parameter.
 */

const READ = { preHandler: requirePermission(PERMISSIONS.ANALYTICS.READ) };
const EXPORT = { preHandler: requirePermission(PERMISSIONS.ANALYTICS.EXPORT) };

const DAY_MS = 86_400_000;
const MAX_WINDOW_DAYS = 1095;

const Query = z.object({
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional(),
  days: z.coerce.number().int().min(1).max(MAX_WINDOW_DAYS).optional(),
  pipelineId: z.string().min(1).max(128).optional(),
  ownerId: z.string().min(1).max(128).optional(),
  format: z.enum(['json', 'csv', 'xlsx']).default('json'),
  section: z.string().min(1).max(64).optional(),
});

const Key = z.object({ key: z.string().min(1).max(64) });

function parseWindow(query: z.infer<typeof Query>): { from: Date; to: Date } {
  const to = query.to ? new Date(query.to) : new Date();
  if (!Number.isFinite(to.getTime())) throw new Error('to must be a valid date');

  if (query.from) {
    const from = new Date(query.from);
    if (!Number.isFinite(from.getTime())) throw new Error('from must be a valid date');
    if (from.getTime() > to.getTime()) throw new Error('from must be before to');
    if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * DAY_MS) {
      throw new Error(`window must be ${MAX_WINDOW_DAYS} days or less`);
    }
    return { from, to };
  }

  const days = query.days ?? 90;
  return { from: new Date(to.getTime() - days * DAY_MS), to };
}

function paramsFor(tenantId: string, query: z.infer<typeof Query>): SalesReportParams {
  const { from, to } = parseWindow(query);
  return {
    tenantId,
    from,
    to,
    pipelineId: query.pipelineId ?? null,
    ownerId: query.ownerId ?? null,
  };
}

function unavailable(reply: { code: (n: number) => { send: (b: unknown) => unknown } }, requestId: string) {
  return reply.code(503).send({
    success: false,
    error: {
      code: 'CRM_READ_MODEL_UNAVAILABLE',
      message:
        'Sales reports need CRM_REPORTING_DATABASE_URL pointed at the CRM reporting read replica.',
      requestId,
    },
  });
}

export async function registerSalesReportsRoutes(
  app: FastifyInstance,
  prisma: ReportingPrisma
): Promise<void> {
  const audit = createReportAuditLogger(prisma);

  app.get('/api/v1/reports/sales', READ, async (_request, reply) => {
    return reply.send({
      success: true,
      data: SALES_REPORTS.map((report) => ({
        key: report.key,
        title: report.title,
        description: report.description,
        sections: report.describe(),
      })),
    });
  });

  app.get('/api/v1/reports/sales/:key', READ, async (request, reply) => {
    const jwt = (request as unknown as { user: JwtPayload }).user;
    const { key } = Key.parse(request.params);
    const query = Query.parse(request.query ?? {});
    const report = getSalesReport(key);
    if (!report) {
      return reply.code(404).send({
        success: false,
        error: { code: 'NOT_FOUND', message: `Unknown sales report: ${key}`, requestId: request.id },
      });
    }

    let params: SalesReportParams;
    try {
      params = paramsFor(jwt.tenantId, query);
    } catch (err) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: err instanceof Error ? err.message : 'Invalid date range',
          requestId: request.id,
        },
      });
    }

    const source = key === 'activity-volume' ? 'activities:read' : 'deals:read';
    if (!checkPermission(jwt.permissions ?? [], source)) {
      return reply.code(403).send({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Report source access required.', requestId: request.id },
      });
    }
    const viewer = jwt.roles?.includes('READ_ONLY');
    if (viewer) params.ownerId = jwt.sub;
    const pool = !viewer && jwt.roles?.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN') && checkPermission(jwt.permissions ?? [], key === 'activity-volume' ? 'activities:read:all' : 'deals:read:all') ? getCrmReadPool() : null;
    const live = pool ? null : await liveSales(key, request.headers.authorization, params).catch(() => null);
    if (!pool && !live) return unavailable(reply, request.id);

    try {
      const startedAt = Date.now();
      const result = live ?? await report.run(executorFor(pool!), params);
      return reply
        .header('cache-control', 'no-store')
        .send({
          success: true,
          data: {
            key: report.key,
            title: report.title,
            description: live ? result.sections[0]?.title : report.description,
            period: { from: params.from.toISOString(), to: params.to.toISOString() },
            filters: { pipelineId: params.pipelineId, ownerId: params.ownerId },
            source: live ? 'crm-live' : 'crm-read-replica',
            generatedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAt,
            sections: result.sections,
            queries: result.queries,
          },
        });
    } catch (err) {
      request.log.error({ err, key }, 'sales report failed');
      return reply.code(502).send({
        success: false,
        error: {
          code: 'REPORT_FAILED',
          message: err instanceof Error ? err.message : 'Report failed',
          requestId: request.id,
        },
      });
    }
  });

  app.get('/api/v1/reports/sales/:key/export', EXPORT, async (request, reply) => {
    const jwt = (request as unknown as { user: JwtPayload }).user;
    const { key } = Key.parse(request.params);
    const query = Query.parse(request.query ?? {});
    const report = getSalesReport(key);
    if (!report) {
      return reply.code(404).send({
        success: false,
        error: { code: 'NOT_FOUND', message: `Unknown sales report: ${key}`, requestId: request.id },
      });
    }

    let params: SalesReportParams;
    try {
      params = paramsFor(jwt.tenantId, query);
    } catch (err) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: err instanceof Error ? err.message : 'Invalid date range',
          requestId: request.id,
        },
      });
    }

    const source = key === 'activity-volume' ? 'activities:read' : 'deals:read';
    if (!checkPermission(jwt.permissions ?? [], source)) {
      return reply.code(403).send({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Report source access required.', requestId: request.id },
      });
    }
    const viewer = jwt.roles?.includes('READ_ONLY');
    if (viewer) params.ownerId = jwt.sub;
    const pool = !viewer && jwt.roles?.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN') && checkPermission(jwt.permissions ?? [], key === 'activity-volume' ? 'activities:read:all' : 'deals:read:all') ? getCrmReadPool() : null;
    const live = pool ? null : await liveSales(key, request.headers.authorization, params).catch(() => null);
    if (!pool && !live) return unavailable(reply, request.id);

    const format = query.format === 'xlsx' ? 'xlsx' : 'csv';
    const result = live ?? await report.run(executorFor(pool!), params);
    const stamp = params.to.toISOString().slice(0, 10);
    const base = `nexus-${report.key}-${stamp}`;

    audit
      .log({
        tenantId: jwt.tenantId,
        userId: jwt.sub,
        action: 'report_exported',
        reportId: `sales:${report.key}`,
        reportName: report.title,
        format,
        metadata: {
          from: params.from.toISOString(),
          to: params.to.toISOString(),
          pipelineId: params.pipelineId,
          ownerId: params.ownerId,
          sections: result.sections.map((s) => s.key),
        },
      })
      .catch((err) => request.log.warn({ err }, 'audit log failed'));

    if (format === 'xlsx') {
      return reply
        .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .header('content-disposition', `attachment; filename="${base}.xlsx"`)
        .header('cache-control', 'no-store')
        .send(toSalesWorkbook(result.sections));
    }

    const section =
      result.sections.find((s) => s.key === query.section) ??
      result.sections.find((s) => s.key !== 'summary') ??
      result.sections[0];
    if (!section) {
      return reply.code(404).send({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Report produced no sections', requestId: request.id },
      });
    }
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${base}-${section.key}.csv"`)
      .header('cache-control', 'no-store')
      .send(toSalesCsv(section));
  });
}
