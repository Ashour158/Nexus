import type { Actor } from '../lib/report-audience.js';
import { InternalServiceError, callInternalService } from '@nexus/service-utils';

export interface QuerySpec {
  datasource?: 'crm' | 'analytics' | 'finance';
  endpoint?: string;
  entity?: string;
  columns?: string[];
  filters?: Array<{ field: string; operator: string; value: string }>;
  groupBy?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  limit?: number;
}

export interface ReportResult {
  columns: string[];
  rows: Record<string, unknown>[];
}

/**
 * Report-builder "run now" for a saved ReportDefinition.
 *
 * The CRM datasource goes through CRM's internal report route with the shared
 * service token. It used to post to the end-user route `/api/v1/reports/query`
 * with `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}` — a shared secret, not
 * a JWT — so the JWT preHandler 401'd every run and the builder could never
 * execute a CRM report.
 *
 * The analytics and finance datasources take a free-form `endpoint` from the
 * saved report, and neither service exposes an internal route for an arbitrary
 * path. Rather than keep sending a credential that is guaranteed to be rejected,
 * this throws a message naming what is missing. Adding a named internal route
 * per dataset is the way to enable them.
 */
function unsupportedDatasource(datasource: string): never {
  throw new InternalServiceError(
    'INTERNAL_SERVICE_REJECTED',
    datasource,
    '',
    `The ${datasource} report datasource has no internal route yet. Add a named internal endpoint in ${datasource}-service and call it from executor.service, or run this report with a user session.`
  );
}

export async function executeReport(
  tenantId: string,
  datasource: string,
  querySpec: QuerySpec,
  params: Record<string, unknown> = {},
  audience?: Actor[]
): Promise<ReportResult> {
  if (datasource === 'crm') {
    const body = await callInternalService<{ data?: ReportResult }>({
      service: 'crm-service',
      baseUrl: process.env.CRM_SERVICE_URL ?? 'http://localhost:3001',
      path: '/api/v1/internal/reporting/query',
      method: 'POST',
      tenantId,
      body: { audience, querySpec: { ...querySpec, ...params } },
    });
    return body.data ?? { columns: querySpec.columns ?? [], rows: [] };
  }

  return unsupportedDatasource(datasource);
}
