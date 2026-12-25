import type { FastifyInstance } from 'fastify';
import { canReadWorkspace } from '../lib/workspace-access.js';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import type { ReportingPrisma } from '../prisma.js';
import { buildFunnelReport } from '../lib/funnel-engine.js';
import { takeSnapshotNow } from '../lib/snapshot.job.js';
import {
  buildWinLossReport,
  dateRangeFromDays,
  visibleDeals,
} from '../lib/canonical-deals.js';

// AUTHZ: match sibling bi.routes.ts — ANALYTICS.READ for reads, ANALYTICS.EXPORT
// for the snapshot-take write. Layers on top of the global jwtVerify preHandler.
const READ = { preHandler: requirePermission(PERMISSIONS.ANALYTICS.READ) };
// Sales reports fetch the caller's deals. Refuse locally before an upstream
// denial is turned into a gateway outage.
const SALES = { preHandler: [READ.preHandler, requirePermission(PERMISSIONS.DEALS.READ)] };
// The historic viewer grant was unscoped. Do not use it for aggregate disclosure.
async function callerDeals(jwt: JwtPayload, auth: string | undefined, from: Date, to: Date, pipelineId?: string) {
  const rows = await visibleDeals(auth, from, to, pipelineId);
  return jwt.roles?.includes('READ_ONLY') ? rows.filter(d => d.ownerId === jwt.sub) : rows;
}

const WRITE = { preHandler: requirePermission(PERMISSIONS.ANALYTICS.EXPORT) };

export async function registerFunnelRoutes(app: FastifyInstance, prisma: ReportingPrisma): Promise<void> {
  app.get('/api/v1/analytics/funnel', SALES, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { from, to, pipelineId } = req.query as { from?: string; to?: string; pipelineId?: string };
    const fromDate = from ? new Date(from) : new Date(Date.now() - 90 * 86400000);
    const toDate = to ? new Date(to) : new Date();
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) toDate.setUTCHours(23,59,59,999);
    if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(toDate.getTime()) || fromDate > toDate) {
      return reply.code(400).send({success:false,error:{code:'VALIDATION_ERROR',message:'Choose a valid date range.'}});
    }

    try {
      const report = await buildFunnelReport(prisma, jwt.tenantId, fromDate, toDate, pipelineId,
        await callerDeals(jwt, req.headers.authorization, fromDate, toDate, pipelineId));
      return reply.send({ success: true, data: report });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Funnel failed';
      return reply.code(502).send({ success: false, error: { code: 'BAD_GATEWAY', message: 'Request failed', details: msg, requestId: req.id } });
    }
  });

  app.get('/api/v1/analytics/win-loss', SALES, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { period, from, to } = req.query as {
      period?: string;
      from?: string;
      to?: string;
    };
    const defaults = dateRangeFromDays(Number(period ?? 90));
    const fromDate = from ? new Date(from) : defaults.from;
    const toDate = to ? new Date(to) : defaults.to;
    if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(toDate.getTime())) {
      return reply.code(400).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'from/to must be valid dates', requestId: req.id },
      });
    }
    try {
      const deals = await callerDeals(jwt, req.headers.authorization, fromDate, toDate);
      return reply.send({
        success: true,
        data: buildWinLossReport(deals, fromDate, toDate),
      });
    } catch (e) {
      const details = e instanceof Error ? e.message : 'Win/loss failed';
      return reply.code(502).send({
        success: false,
        error: { code: 'BAD_GATEWAY', message: 'Request failed', details, requestId: req.id },
      });
    }
  });

  // Pipeline analytics page (/pipeline/analytics) reads funnel + stageDays from
  // this endpoint. Reuses the funnel engine; there was no route here before, so
  // the web /api/reports/pipeline proxy 404'd.
  app.get('/api/v1/reports/pipeline', SALES, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { from, to, pipelineId } = req.query as { from?: string; to?: string; pipelineId?: string };
    const fromDate = from ? new Date(from) : new Date(Date.now() - 90 * 86400000);
    const toDate = to ? new Date(to) : new Date();
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) toDate.setUTCHours(23,59,59,999);
    if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(toDate.getTime()) || fromDate > toDate) {
      return reply.code(400).send({success:false,error:{code:'VALIDATION_ERROR',message:'Choose a valid date range.'}});
    }
    try {
      const report = await buildFunnelReport(prisma, jwt.tenantId, fromDate, toDate, pipelineId,
        await callerDeals(jwt, req.headers.authorization, fromDate, toDate, pipelineId));
      return reply.send({
        funnel: report.stages.map((s) => ({
          stage: s.stage, stageId:s.stageId, pipelineId:s.pipelineId,
          deals: s.count,
          value: s.totalValue,
          nativeValues: s.nativeValues,
          conversion: s.conversionRate,
        })),
        stageDays: report.stages.map((s) => ({ stage: s.stage, days: s.avgDaysInStage })),
        dealFlow: [],
        cohort: [],
        stats: {
          totalDeals: report.totalDeals,
          totalWon: report.totalWon,
          overallConversionRate: report.overallConversionRate,
          avgSalesCycledays: report.avgSalesCycledays,
        },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Pipeline report failed';
      return reply.code(502).send({ success: false, error: { code: 'BAD_GATEWAY', message: 'Request failed', details: msg, requestId: req.id } });
    }
  });

  app.get('/api/v1/analytics/snapshots', { preHandler: [READ.preHandler, requirePermission('deals:read:all')] }, async (req, reply) => {
    if (!await canReadWorkspace(req.user as JwtPayload, ['deal'])) return reply.code(403).send({success:false});
    const jwt = (req as any).user as JwtPayload;
    const { from, to, pipelineId } = req.query as { from?: string; to?: string; pipelineId?: string };
    const fromDate = from ? new Date(from) : new Date(Date.now() - 90 * 86400000);
    const toDate = to ? new Date(to) : new Date();

    const snapshots = await prisma.pipelineSnapshot.findMany({
      where: {
        tenantId: jwt.tenantId,
        ...(pipelineId ? { pipelineId } : {}),
        snapshotDate: { gte: fromDate, lte: toDate },
      },
      orderBy: { snapshotDate: 'asc' },
    });
    return reply.send({ success: true, data: snapshots });
  });

  app.post('/api/v1/analytics/snapshots/take', WRITE, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { pipelineId } = (req.body as { pipelineId?: string }) ?? {};
    await takeSnapshotNow(prisma, jwt.tenantId, pipelineId);
    return reply.send({ success: true, message: 'Snapshot taken' });
  });

  // Like snapshots, cohort aggregates use a tenant-wide service identity.
  app.get('/api/v1/analytics/cohort', { preHandler: [READ.preHandler, requirePermission('deals:read:all')] }, async (req, reply) => {
    const jwt = (req as any).user as JwtPayload;
    const { groupBy = 'ownerId', from, to } = req.query as { groupBy?: string; from?: string; to?: string };

    if (!await canReadWorkspace(jwt, groupBy === 'industry' ? ['deal', 'account'] : ['deal'])) {
      return reply.code(403).send({ success: false });
    }
    const crm = process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
    const qs = new URLSearchParams({ groupBy });
    if (from) qs.set('from', from);
    if (to) qs.set('to', to);
    const res = await fetch(`${crm}/api/v1/internal/reporting/deals/cohort?${qs}`, {
      headers: {
        'x-service-token': process.env.INTERNAL_SERVICE_TOKEN ?? '',
        'x-tenant-id': jwt.tenantId,
      },
    });
    if (!res.ok) return reply.code(502).send({ success: false, error: { code: 'BAD_GATEWAY', message: 'CRM service error', requestId: req.id } });
    const raw = await res.json();
    return reply.send(raw);
  });
}
