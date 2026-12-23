import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSalesReportsRoutes } from '../routes/sales-reports.routes.js';
import { setCrmReadPoolForTests } from '../lib/crm-read/pool.js';
import type { ReportingPrisma } from '../prisma.js';

const JWT_SECRET = '12345678901234567890123456789012';
const TENANT = 'tenant_from_jwt';

/**
 * Stand-in for the CRM read replica. Answers by SQL shape so the route test
 * exercises the real report SQL and the real shaping code, without a database.
 */
function fakePool(rows: { summary?: unknown[]; byStage?: unknown[]; byOwner?: unknown[] } = {}) {
  const query = vi.fn(async (sql: string) => {
    if (/GROUP BY p\."name"/.test(sql)) {
      return { rows: rows.byStage ?? [{ pipeline: 'Sales', stage: '=cmd|calc', stageOrder: 1, openDeals: 2, pipelineValue: '250.005', weightedValue: '100', avgDealSize: '125', avgAgeDays: '12', rottenDeals: 0 }] };
    }
    if (/GROUP BY d\."ownerId"/.test(sql)) {
      return { rows: rows.byOwner ?? [{ ownerId: 'u1', ownerName: 'Sam Reed', openDeals: 2, pipelineValue: '250.01', weightedValue: '100', avgAgeDays: '12' }] };
    }
    return {
      rows: rows.summary ?? [
        { openDeals: 2, pipelineValue: '250.005', weightedValue: '100', avgDealSize: '125.0025', avgAgeDays: '12.04', rottenDeals: 0 },
      ],
    };
  });
  return { query } as unknown as Parameters<typeof setCrmReadPoolForTests>[0] & { query: typeof query };
}

function prismaStub() {
  return {
    reportAuditLog: { create: vi.fn().mockResolvedValue({ id: 'audit_1' }) },
  } as unknown as ReportingPrisma;
}

let app: FastifyInstance;
let prisma: ReportingPrisma;

async function build(): Promise<FastifyInstance> {
  const instance = Fastify();
  await instance.register(jwt, { secret: JWT_SECRET });
  instance.addHook('preHandler', async (request, reply) => {
    try {
      await request.jwtVerify();
    } catch {
      return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED' } });
    }
  });
  prisma = prismaStub();
  await registerSalesReportsRoutes(instance, prisma);
  return instance;
}

function token(permissions: string[] = ['*']): string {
  return app.jwt.sign({ sub: 'user_1', tenantId: TENANT, permissions, roles: ['ADMIN'] });
}

beforeEach(async () => {
  app = await build();
});

afterEach(async () => {
  setCrmReadPoolForTests(null);
  await app.close();
});

describe('GET /api/v1/reports/sales', () => {
  it('lists the sales report catalog', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales',
      headers: { authorization: `Bearer ${token()}` },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.data.map((r: { key: string }) => r.key)).toEqual([
      'pipeline-value',
      'win-rate',
      'velocity',
      'activity-volume',
      'forecast',
    ]);
    expect(body.data[0].sections[0].columns.length).toBeGreaterThan(0);
  });
});

describe('GET /api/v1/reports/sales/:key', () => {
  it('runs the report over the read replica and returns shaped sections', async () => {
    setCrmReadPoolForTests(fakePool());

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales/pipeline-value?days=30',
      headers: { authorization: `Bearer ${token()}` },
    });

    expect(response.statusCode).toBe(200);
    const data = response.json().data;
    expect(data.source).toBe('crm-read-replica');
    expect(data.sections.map((s: { key: string }) => s.key)).toEqual(['summary', 'byStage', 'byOwner']);
    expect(data.sections[0].rows[0]).toMatchObject({ openDeals: 2, pipelineValue: 250.01 });
    expect(data.queries).toHaveLength(3);
  });

  it('scopes the query to the JWT tenant and ignores a spoofed tenant header', async () => {
    const pool = fakePool();
    setCrmReadPoolForTests(pool);

    await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales/pipeline-value',
      headers: { authorization: `Bearer ${token()}`, 'x-tenant-id': 'someone_else' },
    });

    const calls = pool.query.mock.calls as unknown as Array<[string, unknown[]]>;
    expect(calls.length).toBeGreaterThan(0);
    for (const [, params] of calls) {
      expect(params[0]).toBe(TENANT);
      expect(params).not.toContain('someone_else');
    }
  });

  it('404s an unknown report key', async () => {
    setCrmReadPoolForTests(fakePool());
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales/nope',
      headers: { authorization: `Bearer ${token()}` },
    });
    expect(response.statusCode).toBe(404);
  });

  it('400s a window that runs backwards', async () => {
    setCrmReadPoolForTests(fakePool());
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales/win-rate?from=2026-12-01&to=2026-11-01',
      headers: { authorization: `Bearer ${token()}` },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('503s with a named configuration gap when the replica is not configured', async () => {
    setCrmReadPoolForTests(null);
    vi.stubEnv('CRM_REPORTING_DATABASE_URL', '');
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales/win-rate',
      headers: { authorization: `Bearer ${token()}` },
    });
    vi.unstubAllEnvs();
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('CRM_READ_MODEL_UNAVAILABLE');
  });

  it('401s without a token', async () => {
    setCrmReadPoolForTests(fakePool());
    const response = await app.inject({ method: 'GET', url: '/api/v1/reports/sales/win-rate' });
    expect(response.statusCode).toBe(401);
  });
});

describe('GET /api/v1/reports/sales/:key/export', () => {
  it('exports CSV and neutralises formula-injection cells', async () => {
    setCrmReadPoolForTests(fakePool());

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales/pipeline-value/export?format=csv&section=byStage',
      headers: { authorization: `Bearer ${token()}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/csv');
    expect(response.headers['content-disposition']).toContain('.csv');
    expect(response.body).toContain('Stage');
    expect(response.body).toContain(`"'=cmd|calc"`);
  });

  it('exports a real xlsx workbook', async () => {
    setCrmReadPoolForTests(fakePool());

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales/pipeline-value/export?format=xlsx',
      headers: { authorization: `Bearer ${token()}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('spreadsheetml');
    expect(response.rawPayload.subarray(0, 2).toString()).toBe('PK');
  });

  it('writes an audit row for the export', async () => {
    setCrmReadPoolForTests(fakePool());

    await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales/pipeline-value/export?format=csv',
      headers: { authorization: `Bearer ${token()}` },
    });

    const create = (prisma as unknown as { reportAuditLog: { create: ReturnType<typeof vi.fn> } }).reportAuditLog.create;
    expect(create).toHaveBeenCalledTimes(1);
    const entry = create.mock.calls[0][0].data;
    expect(entry).toMatchObject({
      tenantId: TENANT,
      userId: 'user_1',
      action: 'report_exported',
      reportId: 'sales:pipeline-value',
      format: 'csv',
    });
  });

  it('403s an export without the export permission', async () => {
    setCrmReadPoolForTests(fakePool());

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/reports/sales/pipeline-value/export?format=csv',
      headers: { authorization: `Bearer ${token(['analytics:read'])}` },
    });

    expect(response.statusCode).toBe(403);
  });
});

it('does not treat missing source permission as an unavailable replica', async () => {
  for (const path of ['pipeline-value', 'activity-volume', 'pipeline-value/export?format=csv']) {
    const result = await app.inject({
      method: 'GET', url: '/api/v1/reports/sales/' + path,
      headers: { authorization: 'Bearer ' + token(['analytics:read', 'analytics:export']) },
    });
    expect(result.statusCode).toBe(403);
    expect(result.json().error.code).toBe('FORBIDDEN');
  }
});
