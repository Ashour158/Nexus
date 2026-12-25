import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { callInternalService, checkPermission, NexusError, PERMISSIONS, ValidationError, requirePermission } from '@nexus/service-utils';
import type { ClickHouseClient } from '@clickhouse/client';
import { createQueryAnalyticsService, QueryExecutionError } from '../services/query.analytics.js';
import {
  SpecError,
  describeDataset,
  describeAllDatasets,
  isDataset,
  type Dataset,
  type Measure,
  type TimeGrain,
  type Filter,
} from '../services/query.compiler.js';
import {
  runReportWithComparison,
  getTimeSeries,
  getInsights,
  SmartQueryError,
  type CompareRange,
} from '../services/smart.analytics.js';

/**
 * Flexible query execution engine for self-serve BI.
 *
 * POST /api/v1/analytics/query        — execute a whitelisted ReportSpec
 * GET  /api/v1/analytics/query/fields — list whitelisted fields for a dataset
 *
 * Fail-open: a bad spec → 422 (SpecError → ValidationError); a ClickHouse
 * failure → 502. Never fabricates rows.
 */
function canReadDataset(jwt: JwtPayload, dataset: Dataset) {
  // These reports span a whole tenant. An own/team grant cannot authorize
  // the same query until the read model can enforce its ownership scope.
  const resources: Partial<Record<Dataset, string>> = {
    revenue: 'deals', orders: 'quotes', commissions: 'commission', subscriptions: 'billing',
  };
  if (jwt.roles?.includes('READ_ONLY') && ['deals','revenue'].includes(dataset)) return false;
  return checkPermission(jwt.permissions ?? [], `${resources[dataset] ?? dataset}:read:all`);
}

function scopedActivities(jwt:JwtPayload) {
  return !jwt.roles?.some(role=>role==='ADMIN'||role==='SUPER_ADMIN');
}

// The BI read model has no record sharing table. A bare activities:read grant
// never authorizes cross-owner grouping, comparison or drilldown.
export function scopeActivityReport(jwt:JwtPayload, body:Record<string,unknown>) {
  if(!scopedActivities(jwt))return;
  const joins=Array.isArray(body.joins)?body.joins:[];
  if(joins.some(join=>join?.dataset==='activities') || (body.dataset==='activities' && joins.length))
    throw new NexusError('FORBIDDEN','Activity joins require workspace reporting rights',403);
  if(body.dataset!=='activities')return;
  if(!jwt.sub)throw new NexusError('FORBIDDEN','A report owner is required',403);
  body.filters=[...(Array.isArray(body.filters)?body.filters:[]),{field:'owner_id',op:'eq',value:jwt.sub}];
}

export function requireDatasetAccess(jwt: JwtPayload, spec: Record<string, unknown>) {
  const joins = Array.isArray(spec.joins) ? spec.joins : [];
  for (const dataset of [spec.dataset, ...joins.map((join) => join?.dataset)]) {
    if (isDataset(dataset) && !canReadDataset(jwt, dataset)) {
      throw new NexusError('FORBIDDEN', 'Tenant-wide dataset read access is required', 403);
    }
  }
}

async function hasFieldAccess(tenantId: string, roles: string[], spec: Record<string, unknown>) {
  if (roles.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN')) return true;
  const mapping: Record<string,string> = { revenue: 'deal', deals: 'deal', leads: 'lead', activities: 'activity', accounts: 'account', contacts: 'contact' };
  const joins = Array.isArray(spec.joins) ? spec.joins : [];
  const modules = [spec.dataset, ...joins.map(j => j?.dataset)].map(dataset => mapping[String(dataset)]).filter(Boolean);
  if (!modules.length) return true;
  if (!roles.length) return false;
  const result = await callInternalService<{ data?: { allowed: boolean } }>({
    service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://localhost:3001',
    path: '/api/v1/internal/reporting/field-access', method: 'POST', tenantId, body: { modules, roles },
  });
  return result.data?.allowed === true;
}

export async function requireFieldAccess(tenantId: string, roles: string[], spec: Record<string, unknown>) {
  if (!await hasFieldAccess(tenantId, roles, spec)) throw new NexusError('FORBIDDEN', 'Dataset requires unrestricted record and field access', 403);
}

export async function registerQueryAnalyticsRoutes(
  app: FastifyInstance,
  clickhouse: ClickHouseClient
) {
  const svc = createQueryAnalyticsService(clickhouse);
  await app.register(
    async (r) => {
      r.post(
        '/analytics/query',
        { preHandler: requirePermission(PERMISSIONS.ANALYTICS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const body = (request.body ?? {}) as Record<string, unknown>;
          requireDatasetAccess(jwt, body);
          scopeActivityReport(jwt,body);
          await requireFieldAccess(jwt.tenantId, jwt.roles ?? [], body);
          try {
            // Smart period-over-period: `compareToPrevious` + `range { field, from, to }`
            // returns current vs prior equal-length window with per-measure deltas.
            if (body.compareToPrevious) {
              const range = body.range as CompareRange | undefined;
              if (!range) throw new SpecError('compareToPrevious requires `range { field, from, to }`');
              const result = await runReportWithComparison(clickhouse, jwt.tenantId, body, range);
              return reply.send({ success: true, data: result });
            }
            const result = await svc.runReport(jwt.tenantId, body);
            return reply.send({ success: true, data: result });
          } catch (err) {
            if (err instanceof SpecError) {
              // 422 — invalid / non-whitelisted spec.
              throw new ValidationError(err.message);
            }
            if (err instanceof QueryExecutionError || err instanceof SmartQueryError) {
              // 502 — read-model unavailable; do not fabricate rows.
              throw new NexusError('ANALYTICS_QUERY_FAILED', err.message, 502);
            }
            throw err;
          }
        }
      );

      // Drill-down: the individual rows behind one aggregated point.
      // Body: { dataset, joins?, filters?, at: [{ field, timeGrain?, value }], columns?, sort?, limit? }
      r.post(
        '/analytics/query/drilldown',
        { preHandler: requirePermission(PERMISSIONS.ANALYTICS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const body = (request.body ?? {}) as Record<string, unknown>;
          requireDatasetAccess(jwt, body);
          scopeActivityReport(jwt,body);
          await requireFieldAccess(jwt.tenantId, jwt.roles ?? [], body);
          try {
            const result = await svc.runDrillDown(jwt.tenantId, body);
            return reply.send({ success: true, data: result });
          } catch (err) {
            if (err instanceof SpecError) throw new ValidationError(err.message);
            if (err instanceof QueryExecutionError) {
              throw new NexusError('ANALYTICS_QUERY_FAILED', err.message, 502);
            }
            throw err;
          }
        }
      );

      r.get(
        '/analytics/query/fields',
        { preHandler: requirePermission(PERMISSIONS.ANALYTICS.READ) },
        async (request, reply) => {
          const dataset = (request.query as { dataset?: string }).dataset;
          if (!isDataset(dataset)) {
            throw new ValidationError('unknown or missing dataset');
          }
          requireDatasetAccess(request.user as JwtPayload, { dataset });
          return reply.send({ success: true, data: describeDataset(dataset) });
        }
      );

      // Full dataset catalog for a dynamic report-builder UI: every dataset +
      // its measures / dimensions / filters / time fields.
      r.get(
        '/analytics/datasets',
        { preHandler: requirePermission(PERMISSIONS.ANALYTICS.READ) },
        async (request, reply) => {
          const check = (request.query as { check?: string }).check;
          if (check !== undefined) {
            if (!isDataset(check)) throw new ValidationError('unknown dataset');
            const jwt = request.user as JwtPayload;
            // Metadata-only probe. Execution and drilldown still authorize independently.
            const allowed = canReadDataset(jwt, check) &&
              await hasFieldAccess(jwt.tenantId, jwt.roles ?? [], { dataset: check });
            return reply.send({ success: true, data: { allowed } });
          }
          const datasets = describeAllDatasets().filter(({ dataset }) => canReadDataset(request.user as JwtPayload, dataset));
          return reply.send({ success: true, data: { datasets } });
        }
      );

      // Time-series: any measure bucketed by day/week/month for charting.
      // Body: { dataset, measure?, grain?, filters?, timeField? }. Fail-open.
      r.post(
        '/analytics/timeseries',
        { preHandler: requirePermission(PERMISSIONS.ANALYTICS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const body = (request.body ?? {}) as {
            dataset?: string;
            measure?: Measure;
            grain?: TimeGrain;
            filters?: Filter[];
            timeField?: string;
          };
          if (!isDataset(body.dataset)) throw new ValidationError('unknown or missing dataset');
          requireDatasetAccess(jwt, { dataset: body.dataset });
          scopeActivityReport(jwt,body);
          await requireFieldAccess(jwt.tenantId, jwt.roles ?? [], { dataset: body.dataset });
          try {
            const result = await getTimeSeries(clickhouse, jwt.tenantId, {
              dataset: body.dataset,
              measure: body.measure,
              grain: body.grain,
              filters: body.filters,
              timeField: body.timeField,
            });
            return reply.send({ success: true, data: result });
          } catch (err) {
            if (err instanceof SpecError) throw new ValidationError(err.message);
            throw err;
          }
        }
      );

      // Smart insights: top movers (MoM), anomalies (z-score), trend direction.
      // GET /analytics/insights?dataset=&grain=&measureField=&measureAgg=&sigma=&topN=
      r.get(
        '/analytics/insights',
        { preHandler: requirePermission(PERMISSIONS.ANALYTICS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const q = request.query as {
            dataset?: string;
            grain?: TimeGrain;
            measureField?: string;
            measureAgg?: Measure['agg'];
            sigma?: string;
            topN?: string;
          };
          if (!isDataset(q.dataset)) throw new ValidationError('unknown or missing dataset');
          requireDatasetAccess(jwt, { dataset: q.dataset });
          if (q.dataset==='activities' && scopedActivities(jwt)) throw new NexusError('FORBIDDEN','Workspace activity insights are restricted',403);
          await requireFieldAccess(jwt.tenantId, jwt.roles ?? [], { dataset: q.dataset });
          const measure: Measure | undefined =
            q.measureField && q.measureAgg ? { field: q.measureField, agg: q.measureAgg } : undefined;
          try {
            const result = await getInsights(clickhouse, jwt.tenantId, q.dataset, {
              grain: q.grain,
              measure,
              sigma: q.sigma !== undefined ? Number(q.sigma) : undefined,
              topN: q.topN !== undefined ? Number(q.topN) : undefined,
            });
            return reply.send({ success: true, data: result });
          } catch (err) {
            if (err instanceof SpecError) throw new ValidationError(err.message);
            throw err;
          }
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
