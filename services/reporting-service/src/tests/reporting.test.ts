import type { FastifyInstance } from 'fastify';
import { currentTenantScope } from '@nexus/service-utils';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const state: { app?: FastifyInstance } = {};
  const prisma = {
    $queryRaw: vi.fn().mockResolvedValue([{ ok: 1 }]),
    $disconnect: vi.fn().mockResolvedValue(undefined),
    dashboard: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'dashboard_1',
          tenantId: 'tenant_1',
          name: 'Sales Overview',
          widgets: [],
          isPinned: true,
        },
      ]),
    },
    dashboardWidget: {},
    reportDefinition: {},
    definitionReportSchedule: {},
  };

  return {
    state,
    prisma,
    startService: vi.fn(
      async (
        app: FastifyInstance,
        _port: number,
        registerRoutes: (app: FastifyInstance) => Promise<void>
      ) => {
        state.app = app;
        await registerRoutes(app);
      }
    ),
    startSnapshotScheduler: vi.fn(),
    startScheduleRunner: vi.fn(),
  };
});

vi.mock('@nexus/service-utils/tracing', () => ({
  startTracing: vi.fn(),
}));

vi.mock('@nexus/service-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nexus/service-utils')>();
  return {
    ...actual,
    startService: harness.startService,
  };
});

vi.mock('../prisma.js', () => ({
  // The plain client supports health checks only. A dashboard route that receives
  // this client instead of the scoped one will fail the HTTP assertion below.
  getPrisma: vi.fn(() => ({ $queryRaw: harness.prisma.$queryRaw, $disconnect: harness.prisma.$disconnect })),
  getScopedPrisma: vi.fn(() => harness.prisma),
}));

vi.mock('../graphql/index.js', () => ({
  registerGraphQL: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/snapshot.job.js', () => ({
  startSnapshotScheduler: harness.startSnapshotScheduler,
}));

// The real module, with only the interval runner stubbed. Spreading the actual module
// keeps one way of faking it - the tenant-walk case below needs runDueSchedules itself,
// and a mock that replaced the whole module would make that function unavailable here
// and force a second, competing fake somewhere else.
vi.mock('../lib/schedule-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/schedule-runner.js')>()),
  startScheduleRunner: harness.startScheduleRunner,
}));

describe('reporting-service', () => {
  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', '12345678901234567890123456789012');
    await import('../index.js');
  });

  afterAll(async () => {
    await harness.state.app?.close();
    vi.unstubAllEnvs();
  });

  it('reports healthy when the database check succeeds', async () => {
    const app = harness.state.app;
    expect(app).toBeDefined();

    const response = await app!.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'healthy',
      service: 'reporting-service',
    });
    expect(harness.prisma.$queryRaw).toHaveBeenCalled();
  });

  it('lists dashboards for the authenticated tenant', async () => {
    const app = harness.state.app!;
    const token = (app as any).jwt.sign({
      sub: 'user_1',
      tenantId: 'tenant_1',
      permissions: ['*'],
      roles: ['ADMIN'],
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/dashboards',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: [{ id: 'dashboard_1', name: 'Sales Overview' }],
    });
    expect(harness.prisma.dashboard.findMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenant_1' },
      include: { widgets: { orderBy: { position: 'asc' } } },
      orderBy: [{ isPinned: 'desc' }, { updatedAt: 'desc' }],
    });
  });
});

describe('the schedule runner walks tenants', () => {
  /**
   * runDueSchedules used to read all three schedule tables on the plain client with no
   * tenant predicate. A plain client returns rows, so nothing ever said the scan was
   * wrong: every tick walked the whole estate, filtered nothing, and reported healthy.
   *
   * No module is mocked for this. runInTenantScope is an AsyncLocalStorage binding and
   * activeTenants is one tagged-template query, so a fake client can be handed to the
   * real runner and the calls it makes are the evidence: each table is asked once per
   * tenant, and every ask happens inside that tenant's scope.
   */
  function fakeClient() {
    const seen: string[] = [];
    const rows = [{ tenant_id: 'tenant-a' }, { tenant_id: 'tenant-b' }];
    const model = (name: string) => ({
      findMany: vi.fn(async () => {
        seen.push(`${name}:${currentTenantScope()?.tenantId ?? 'no-tenant'}`);
        return [];
      }),
      update: vi.fn(async () => ({})),
    });
    return {
      seen,
      client: {
        $queryRaw: vi.fn(async () => rows),
        biDashboard: model('BiDashboard'),
        reportSchedule: model('ReportSchedule'),
        definitionReportSchedule: model('DefinitionReportSchedule'),
        biReportSchedule: model('BiReportSchedule'),
      },
    };
  }

  it('asks each table once per tenant, inside that tenant scope', async () => {
    const { runDueSchedules } = await import('../lib/schedule-runner.js');
    const { seen, client } = fakeClient();

    await runDueSchedules(client as never);

    expect(seen.filter((entry) => entry.endsWith(':no-tenant'))).toEqual([]);
    for (const table of ['BiDashboard', 'ReportSchedule', 'DefinitionReportSchedule', 'BiReportSchedule']) {
      expect(seen.filter((entry) => entry.startsWith(`${table}:`))).toEqual([
        `${table}:tenant-a`,
        `${table}:tenant-b`,
      ]);
    }
  });
});
