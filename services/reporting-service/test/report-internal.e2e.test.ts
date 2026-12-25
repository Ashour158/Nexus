/**
 * End-to-end: a report returns real rows for a seeded tenant with no user JWT.
 *
 * The reporting engine runs against real crm-service and analytics-service
 * routes in this process with an in-memory CRM database, fake ClickHouse
 * client and fixed tenant FX snapshot. No finance provider is contacted.
 *
 * Before the fix, both paths sent `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}`
 * to end-user routes. That token is a shared secret, not a JWT, so the requests
 * were 401'd, the 401 was swallowed, and every analytics-backed report or
 * scheduled report for a non-deals dataset came back empty and healthy.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerInternalReportingRoutes } from '../../crm-service/src/routes/internal-reporting.routes';
import { registerInternalAnalyticsRoutes } from '../../analytics-service/src/routes/internal.routes';
import { executeReport, type ReportQuery } from '../src/lib/report-engine';
import { executeReport as executeBuilderReport } from '../src/services/executor.service';
import { analyticsClient } from '../src/lib/analytics-client';
import { memoryPrisma } from './helpers/memory-prisma';

vi.mock('../../analytics-service/src/services/rates.service.js', () => ({
  ratesService: { snapshot: async () => ({ baseCurrency: 'USD', fetchedAt: 0, toBase: {} }) },
}));

const SERVICE_TOKEN = 'test-mesh-token';
const TENANT = 'tenant-report-test';

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

describe('reporting internal paths end to end', () => {
  let crmApp: FastifyInstance;
  let analyticsApp: FastifyInstance;
  let crmUrl: string;
  let analyticsUrl: string;
  let rejectingApp: FastifyInstance;
  let rejectingUrl: string;
  const crmRequests: Array<{ path: string; headers: Record<string, unknown> }> = [];
  const analyticsRequests: Array<{ path: string; headers: Record<string, unknown> }> = [];
  const clickhouseQueries: Array<{ query: string; params: Record<string, unknown> }> = [];
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;

    const crmPrisma = memoryPrisma({
      contact: [
        { id: 'con_1', tenantId: TENANT, firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', deletedAt: null },
        { id: 'con_2', tenantId: TENANT, firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com', deletedAt: null },
        { id: 'con_3', tenantId: TENANT, firstName: 'Katherine', lastName: 'Johnson', email: 'kj@example.com', deletedAt: null },
        { id: 'con_other', tenantId: 'tenant-other', firstName: 'Not', lastName: 'Yours', email: 'other@example.com', deletedAt: null },
      ],
      deal: [
        { id: 'deal_1', tenantId: TENANT, name: 'Renewal', amount: 1200, status: 'WON', deletedAt: null },
        { id: 'deal_2', tenantId: TENANT, name: 'Expansion', amount: 800, status: 'OPEN', deletedAt: null },
      ],
      lead: [],
      activity: [],
      account: [],
    });

    crmApp = Fastify({ logger: false });
    crmApp.addHook('onRequest', async (request) => {
      crmRequests.push({ path: request.url, headers: { ...request.headers } });
    });
    await registerInternalReportingRoutes(crmApp, crmPrisma as any);
    crmUrl = await listen(crmApp);

    // A ClickHouse client is the only thing analytics-service needs here.
    const fakeClickhouse = {
      async query(args: { query: string; query_params?: Record<string, unknown> }) {
        clickhouseQueries.push({ query: args.query, params: args.query_params ?? {} });
        // Dispatch on the result columns, not shared fields in the nested
        // deal projection. Pipeline, revenue and forecast all read pipeline_id.
        if (args.query.includes('AS totalDeals')) {
          return {
            json: async () => [
              { totalDeals: '4', totalValue: '12000', avgDealSize: '3000', avgDaysInPipeline: '7' },
            ],
          };
        }
        if (args.query.includes('AS ownerId')) {
          return {
            json: async () => [
              { ownerId: 'user_1', totalRevenue: '6000', wonDeals: '2', lostDeals: '0' },
              { ownerId: 'user_2', totalRevenue: '3000', wonDeals: '1', lostDeals: '1' },
            ],
          };
        }
        if (args.query.includes('AS totalRevenue')) {
          return { json: async () => [{ totalRevenue: '9000', wonDeals: '3', lostDeals: '1' }] };
        }
        if (args.query.includes('AS won,')) {
          return { json: async () => [{ won: '2', total: '5' }] };
        }
        if (args.query.includes('AS converted')) {
          return {
            json: async () => [
              { deal_id: 'a', converted: '50000', probability: 80, expected_close_date: '2026-01-12' },
              { deal_id: 'b', converted: '40000', probability: 25, expected_close_date: '2026-01-21' },
            ],
          };
        }
        throw new Error('Unexpected analytics query in reporting end-to-end test');
      },
    };

    analyticsApp = Fastify({ logger: false });
    analyticsApp.addHook('onRequest', async (request) => {
      analyticsRequests.push({ path: request.url, headers: { ...request.headers } });
    });
    await registerInternalAnalyticsRoutes(analyticsApp, fakeClickhouse as any);
    analyticsUrl = await listen(analyticsApp);

    // A service that rejects every internal call, for the failure-path test.
    // (Swapping INTERNAL_SERVICE_TOKEN inside one process would change the
    // server's expectation too, since both sides read the same env var.)
    rejectingApp = Fastify({ logger: false });
    rejectingApp.all('/api/v1/internal/*', async (_request, reply) =>
      reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED' } })
    );
    rejectingUrl = await listen(rejectingApp);

    process.env.CRM_SERVICE_URL = crmUrl;
    // Carry the suffix a real deployment uses, to prove it is stripped.
    process.env.ANALYTICS_SERVICE_URL = `${analyticsUrl}/api/v1/analytics`;
  });

  afterAll(async () => {
    await crmApp.close();
    await analyticsApp.close();
    await rejectingApp.close();
    process.env = { ...originalEnv };
  });

  beforeEach(() => {
    crmRequests.length = 0;
    analyticsRequests.length = 0;
    clickhouseQueries.length = 0;
    process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
    process.env.CRM_SERVICE_URL = crmUrl;
    process.env.ANALYTICS_SERVICE_URL = `${analyticsUrl}/api/v1/analytics`;
  });

  function contactsQuery(overrides: Partial<ReportQuery> = {}): ReportQuery {
    return {
      objectType: 'contacts',
      columns: ['id', 'email'],
      filters: [],
      limit: 50,
      offset: 0,
      ...overrides,
    };
  }

  it('returns contacts for a seeded tenant on the scheduled (no user JWT) path', async () => {
    const result = await executeReport({} as any, TENANT, contactsQuery(), {
      serviceToken: SERVICE_TOKEN,
    });

    expect(result.total).toBe(3);
    expect(result.rows.map((row) => row.email).sort()).toEqual([
      'ada@example.com',
      'grace@example.com',
      'kj@example.com',
    ]);
  });

  it('returns deals on the same path', async () => {
    const result = await executeReport(
      {} as any,
      TENANT,
      { objectType: 'deals', columns: ['id', 'name', 'amount'], filters: [], limit: 50, offset: 0 },
      { serviceToken: SERVICE_TOKEN }
    );

    expect(result.total).toBe(2);
    expect(result.rows.map((row) => row.name).sort()).toEqual(['Expansion', 'Renewal']);
  });

  it('does not return another tenant rows', async () => {
    const result = await executeReport({} as any, 'tenant-other', contactsQuery(), {
      serviceToken: SERVICE_TOKEN,
    });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].email).toBe('other@example.com');
  });

  it('rejects aggregate reports without an audience or with an own-only reader', async () => {
    const query: ReportQuery = { objectType:'pipeline_analytics', columns:['totalDeals'], filters:[], limit:10, offset:0 };
    for (const audience of [undefined, [{sub:'seller', roles:['REP'], permissions:['deals:read:own']}]]) {
      await expect(executeReport({} as any, TENANT, query, { serviceToken:SERVICE_TOKEN, audience }))
        .rejects.toThrow('Tenant-wide deals access required');
    }
    expect(clickhouseQueries).toHaveLength(0);
  });

  const audience = [{ sub:'owner', roles:['ADMIN'], permissions:['deals:read:all'] }];

  it('returns non-empty pipeline analytics rows through the internal analytics route', async () => {
    const result = await executeReport(
      {} as any,
      TENANT,
      {
        objectType: 'pipeline_analytics',
        columns: ['totalDeals', 'totalValue', 'avgDealSize', 'avgDaysInPipeline'],
        filters: [],
        limit: 50,
        offset: 0,
      },
      { serviceToken: SERVICE_TOKEN, audience }
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ totalDeals: 4, totalValue: 12000, avgDealSize: 3000 });
    expect(clickhouseQueries).toHaveLength(1);
    expect(clickhouseQueries[0].params.tenantId).toBe(TENANT);
  });

  it('returns non-empty revenue analytics rows and forwards the report year', async () => {
    const result = await executeReport(
      {} as any,
      TENANT,
      {
        objectType: 'revenue_analytics',
        columns: ['totalRevenue', 'wonDeals', 'lostDeals'],
        filters: [{ field: 'year', operator: 'eq', value: '2025' }],
        limit: 50,
        offset: 0,
      },
      { serviceToken: SERVICE_TOKEN, audience }
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ totalRevenue: 9000, wonDeals: 3 });
    // The revenue summary rejects a call without a year, which is why it was
    // always empty; the engine now sends the report's year.
    const revenueRequest = analyticsRequests.find((request) =>
      request.path.includes('/internal/analytics/revenue/summary')
    );
    expect(revenueRequest?.path).toContain('year=2025');
    expect(clickhouseQueries[0].params.from).toBe('2025-01-01T00:00:00Z');
  });

  it('calls both services on the internal service-token path, never with a Bearer header', async () => {
    await executeReport({} as any, TENANT, contactsQuery(), { serviceToken: SERVICE_TOKEN });
    await executeReport(
      {} as any,
      TENANT,
      { objectType: 'pipeline_analytics', columns: ['totalDeals'], filters: [], limit: 10, offset: 0 },
      { serviceToken: SERVICE_TOKEN, audience }
    );

    for (const request of [...crmRequests, ...analyticsRequests]) {
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers['x-service-token']).toBe(SERVICE_TOKEN);
      expect(request.headers['x-tenant-id']).toBe(TENANT);
      expect(request.path).toContain('/internal/');
    }
  });

  it('throws instead of returning empty rows when the service token is rejected', async () => {
    process.env.CRM_SERVICE_URL = rejectingUrl;

    const error = await executeReport({} as any, TENANT, contactsQuery(), {
      serviceToken: SERVICE_TOKEN,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).toContain('401');
    // The old behavior was an empty result set that looked like "no data".
    expect((error as { code?: string }).code).toBe('INTERNAL_SERVICE_REJECTED');
  });

  it('feeds the dashboard tiles through the internal analytics routes', async () => {
    const pipeline = await analyticsClient.getPipelineSummary(TENANT);
    expect(pipeline).toMatchObject({ totalDeals: 4, totalValue: 12000 });

    const byRep = await analyticsClient.getRevenueByRep(TENANT, { year: 2025 });
    expect(byRep).toMatchObject([
      { ownerId: 'user_1', totalRevenue: 6000, wonDeals: 2 },
      { ownerId: 'user_2', totalRevenue: 3000, wonDeals: 1 },
    ]);

    const forecast = await analyticsClient.getForecast(TENANT);
    expect(forecast).toMatchObject({
      totalPipeline: '90000.00',
      weightedPipeline: '50000.00',
      winRatePct: 40,
      forecastByMonth: [{ month: '2026-01', total: '90000.00', weighted: '50000.00' }],
    });

    for (const request of analyticsRequests) {
      expect(request.path).toContain('/internal/analytics/');
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers['x-service-token']).toBe(SERVICE_TOKEN);
    }
  });

  it('runs a saved report builder CRM report through the internal route', async () => {
    const result = await executeBuilderReport(TENANT, 'crm', {
      entity: 'contact',
      columns: ['id', 'email'],
      limit: 50,
    });

    expect(result.rows).toHaveLength(3);
    expect(crmRequests.at(-1)?.path).toContain('/internal/reporting/query');
  });
});
