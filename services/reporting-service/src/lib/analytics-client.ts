import { callInternalService } from '@nexus/service-utils';

/**
 * Thin client for analytics-service (ClickHouse-backed read model), used by the
 * dashboard tiles and the BI routes.
 *
 * Auth: every call goes to an `/internal/analytics/*` route with the shared
 * service token (`x-service-token`) and the tenant in `x-tenant-id`. This used to
 * send `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}` to the public
 * `/analytics/*` routes, which are guarded by the user-JWT preHandler, so every
 * dashboard tile was 401'd and rendered empty.
 *
 * Failure handling stays fail-open on purpose: dashboards should still render
 * when analytics-service is down, so a failure returns `null` for the caller to
 * render as "unavailable". The difference is that a *working* service now
 * actually answers.
 */

const DEFAULT_TIMEOUT_MS = 4000;

function analyticsBaseUrl(): string {
  const raw = process.env.ANALYTICS_SERVICE_URL ?? 'http://localhost:3008/api/v1/analytics';
  const idx = raw.indexOf('/api/v1');
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

/** Guarded GET against an internal analytics route. `null` means unavailable. */
async function analyticsGet<T>(
  tenantId: string,
  path: string,
  query: Record<string, string | number | undefined> = {},
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T | null> {
  try {
    const body = await callInternalService<{ success?: boolean; data?: T }>({
      service: 'analytics-service',
      baseUrl: analyticsBaseUrl(),
      path,
      tenantId,
      query,
      timeoutMs,
    });
    return body?.data ?? null;
  } catch {
    // Timeout, connection error, non-2xx, malformed body: the caller renders
    // "unavailable" rather than an empty chart that looks like real zeros.
    return null;
  }
}

export interface QueryResult {
  rows: Record<string, unknown>[];
  [key: string]: unknown;
}

/**
 * Execute a ReportSpec through analytics-service's internal query route.
 *
 * The public `POST /query` derives the tenant from the caller's JWT. A caller
 * that already has one (the BI route forwards it) can use that route directly;
 * everyone else comes through here with the service token and an explicit tenant.
 */
export function runReportSpec(
  tenantId: string,
  spec: unknown,
  authHeader?: string
): Promise<QueryResult | null> {
  if (authHeader && authHeader.trim().length > 0) {
    return (async () => {
      try {
        const res = await fetch(`${analyticsBaseUrl()}/api/v1/analytics/query`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: authHeader,
            'x-tenant-id': tenantId,
          },
          body: JSON.stringify(spec),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { data?: QueryResult };
        return body.data ?? null;
      } catch {
        return null;
      }
    })();
  }

  return (async () => {
    try {
      const body = await callInternalService<{ data?: QueryResult }>({
        service: 'analytics-service',
        baseUrl: analyticsBaseUrl(),
        path: '/api/v1/internal/analytics/query',
        method: 'POST',
        tenantId,
        body: { tenantId, spec },
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
      return body.data ?? null;
    } catch {
      return null;
    }
  })();
}

export interface PipelineSummary {
  totalDeals: number;
  totalValue: number;
  avgDealSize: number;
  avgDaysInPipeline: number;
}

export interface RevenueSummary {
  totalRevenue: number;
  wonAmount?: number;
  wonDeals: number;
  lostDeals: number;
  winRate: number;
  winRatePct?: number;
  avgSalePrice: number;
}

export interface RevenueByRep {
  ownerId: string;
  totalRevenue: number;
  wonDeals: number;
  winRate: number;
}

export interface ActivitySummary {
  [key: string]: unknown;
}

export interface ForecastData {
  weightedPipeline: string;
  totalPipeline: string;
  winRatePct: number;
  winRate?: number;
  forecastByMonth: Array<{ month: string; weighted: string; total: string }>;
}

export const analyticsClient = {
  getPipelineSummary(tenantId: string, pipelineId?: string): Promise<PipelineSummary | null> {
    return analyticsGet<PipelineSummary>(tenantId, '/api/v1/internal/analytics/pipeline/summary', {
      pipelineId,
    });
  },

  getRevenueSummary(
    tenantId: string,
    period: { year: number; quarter?: number }
  ): Promise<RevenueSummary | null> {
    return analyticsGet<RevenueSummary>(tenantId, '/api/v1/internal/analytics/revenue/summary', {
      year: period.year,
      quarter: period.quarter,
    });
  },

  getRevenueByRep(
    tenantId: string,
    period: { year: number; quarter?: number }
  ): Promise<RevenueByRep[] | null> {
    return analyticsGet<RevenueByRep[]>(tenantId, '/api/v1/internal/analytics/revenue/by-rep', {
      year: period.year,
      quarter: period.quarter,
    });
  },

  getActivitySummary(tenantId: string): Promise<ActivitySummary | null> {
    return analyticsGet<ActivitySummary>(tenantId, '/api/v1/internal/analytics/activities/summary');
  },

  getForecast(tenantId: string): Promise<ForecastData | null> {
    return analyticsGet<ForecastData>(tenantId, '/api/v1/internal/analytics/forecast/weighted-pipeline');
  },
};
