import { requireFieldAccess } from './query.routes.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { NexusError, ValidationError, verifyInternalServiceToken } from '@nexus/service-utils';
import type { ClickHouseClient } from '@clickhouse/client';
import { createQueryAnalyticsService, QueryExecutionError } from '../services/query.analytics.js';
import { SpecError } from '../services/query.compiler.js';
import { createPipelineAnalyticsService } from '../services/pipeline.analytics.js';
import { createRevenueAnalyticsService } from '../services/revenue.analytics.js';
import { createActivityAnalyticsService } from '../services/activity.analytics.js';
import { createForecastAnalyticsService } from '../services/forecast.analytics.js';

/**
 * Internal (docker-network-only) analytics execution for callers that have no
 * end-user JWT — chiefly reporting-service's schedule runner, which renders a
 * saved BI report on a cron with nobody logged in.
 *
 * The shared `createService` bootstrap skips its global JWT preHandler for
 * `/api/v1/internal/*` requests carrying a valid `x-service-token`
 * (packages/service-utils/src/server.ts), so the check below is the
 * authoritative gate.
 */

/**
 * Gate for the internal routes — STRICT, unlike the permissive-when-unconfigured
 * variant other services use for their own internal routes.
 *
 * The difference matters: this route takes `tenantId` from the request BODY
 * rather than from a verified token, so it can read across tenants by design.
 * Permitting it when `INTERNAL_SERVICE_TOKEN` is unset would turn a missing env
 * var into an unauthenticated cross-tenant read. Fail closed instead.
 */
function tenantIdFromRequest(req: FastifyRequest): string | null {
  const raw = req.headers['x-tenant-id'];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : null;
}

function verifyServiceToken(req: FastifyRequest): boolean {
  return verifyInternalServiceToken(req.headers['x-service-token']);
}

export async function registerInternalAnalyticsRoutes(app: FastifyInstance, clickhouse: ClickHouseClient) {
  const svc = createQueryAnalyticsService(clickhouse);
  const pipeline = createPipelineAnalyticsService(clickhouse);
  const revenue = createRevenueAnalyticsService(clickhouse);
  const activity = createActivityAnalyticsService(clickhouse);
  const forecast = createForecastAnalyticsService(clickhouse);

  await app.register(
    async (r) => {
      /**
       * Execute a ReportSpec on behalf of a named tenant.
       * Body: { tenantId, spec }
       */
      r.post('/internal/analytics/query', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        }
        const body = (request.body ?? {}) as { tenantId?: unknown; spec?: unknown; audience?: { roles: string[] }[] };
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId || body.tenantId !== tenantId) {
          throw new ValidationError('tenantId must match x-tenant-id');
        }
        try {
          if (body.audience) {
            const checked = new Set<string>();
            for (const actor of body.audience) {
              const key = JSON.stringify(actor.roles);
              if (checked.has(key)) continue;
              await requireFieldAccess(tenantId, actor.roles, body.spec as Record<string, unknown>);
              checked.add(key);
            }
          }
          const result = await svc.runReport(tenantId, body.spec ?? {});
          return reply.send({ success: true, data: result });
        } catch (err) {
          if (err instanceof SpecError) throw new ValidationError(err.message);
          if (err instanceof QueryExecutionError) {
            throw new NexusError('ANALYTICS_QUERY_FAILED', err.message, 502);
          }
          throw err;
        }
      });
      /**
       * Pipeline and revenue summaries for callers with no end-user JWT —
       * reporting-service's dashboards and scheduled reports.
       *
       * Both used to be requested from the public `/analytics/*` routes with
       * `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}`, which is a shared
       * secret and not a JWT, so the JWT preHandler 401'd every call and
       * report-engine read the 401 as an empty result set.
       *
       * Tenant comes from `x-tenant-id` (never from a body) and the token check
       * is the strict one above: this is a cross-tenant read surface.
       */
      r.get('/internal/analytics/pipeline/summary', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) throw new ValidationError('x-tenant-id header is required');
        const pipelineId = (request.query as { pipelineId?: string }).pipelineId;
        return reply.send({ success: true, data: await pipeline.getPipelineSummary(tenantId, pipelineId) });
      });

      r.get('/internal/analytics/revenue/summary', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) throw new ValidationError('x-tenant-id header is required');
        const q = request.query as { year?: string; quarter?: string };
        const year = Number(q.year);
        if (!Number.isInteger(year) || year < 2000 || year > 2100) {
          throw new ValidationError('year is required and must be a four-digit year');
        }
        const quarterRaw = q.quarter === undefined ? undefined : Number(q.quarter);
        if (quarterRaw !== undefined && (!Number.isInteger(quarterRaw) || quarterRaw < 1 || quarterRaw > 4)) {
          throw new ValidationError('quarter must be 1-4 when provided');
        }
        return reply.send({
          success: true,
          data: await revenue.getRevenueSummary(tenantId, { year, quarter: quarterRaw }),
        });
      });

      r.get('/internal/analytics/revenue/by-rep', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) throw new ValidationError('x-tenant-id header is required');
        const q = request.query as { year?: string; quarter?: string };
        const year = Number(q.year);
        if (!Number.isInteger(year) || year < 2000 || year > 2100) {
          throw new ValidationError('year is required and must be a four-digit year');
        }
        const quarterRaw = q.quarter === undefined ? undefined : Number(q.quarter);
        return reply.send({
          success: true,
          data: await revenue.getRevenueByRep(tenantId, { year, quarter: quarterRaw }),
        });
      });

      r.get('/internal/analytics/activities/summary', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) throw new ValidationError('x-tenant-id header is required');
        return reply.send({ success: true, data: await activity.getActivitySummary(tenantId) });
      });

      r.get('/internal/analytics/forecast/weighted-pipeline', async (request, reply) => {
        if (!verifyServiceToken(request)) {
          throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) throw new ValidationError('x-tenant-id header is required');
        return reply.send({ success: true, data: await forecast.getWeightedPipeline(tenantId) });
      });
    },
    { prefix: '/api/v1' }
  );
}
