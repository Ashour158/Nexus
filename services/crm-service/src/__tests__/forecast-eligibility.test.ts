import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { registerForecastRoutes } from '../routes/forecast.routes.js';
import { registerInternalReportingRoutes } from '../routes/internal-reporting.routes.js';

vi.mock('../lib/team-resolver.js', () => ({
  resolveTeamMemberIds: async (userId: string) => userId === 'manager' ? ['manager', 'rep'] : [userId],
}));
vi.mock('../lib/forecast-rollup.service.js', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/forecast-rollup.service.js')>(),
  fetchOrgChart: async () => [{ userId: 'manager', directReports: [{ userId: 'rep' }] }, { userId: 'admin' }],
}));

vi.mock('../lib/currency.js', () => ({
  ratesService: {
    snapshot: async () => ({ baseCurrency: 'USD' }),
    convertToBase: async (_tenant: string, amount: number) => ({ resolved: true, baseAmount: amount }),
  },
}));

afterEach(() => vi.unstubAllEnvs());

const base = {
  id: 'eligible', ownerId: 'rep', stageId: 'qualified', stage: { name: 'Qualified', probability: 40 },
  status: 'OPEN', probability: 10, forecastCategory: 'PIPELINE', currency: 'USD', amount: 1000,
  expectedCloseDate: new Date('2027-01-01'), aiWinProbability: null,
};

it('rounds weighted rollups to the reporting currency precision', async () => {
  const { forecastMoney } = await import('../lib/forecast-rollup.service.js');
  expect(forecastMoney(1.2345, 'KWD')).toBe(1.235);
  expect(forecastMoney(1.5, 'JPY')).toBe(2);
  expect(forecastMoney(1.2345, 'USD')).toBe(1.23);
});

it('reconciles the headline, rep, stage, what-if and separate unscheduled group after edits', async () => {
  const app = Fastify();
  const big = { ...base, id: 'big', amount: 5000, forecastCategory: 'OMITTED' };
  const dated = [base, big, { ...base, id: 'invalid', forecastCategory: 'CLOSED' },
    { ...base, id: 'dormant', status: 'DORMANT' }];
  const unscheduled = { ...base, id: 'unscheduled', expectedCloseDate: null, amount: 100.55 };
  const findMany = vi.fn(async ({ where }) => {
    if (where.status === 'WON') return [{ ...base, id: 'won', status: 'WON', amount: 75 }];
    return where.OR ? [...dated, unscheduled] : dated;
  });
  app.addHook('preHandler', async req => {
    Object.assign(req, { user: { tenantId: 'tenant', sub: 'rep', roles: ['ADMIN'], permissions: ['*'] } });
  });
  try {
    await registerForecastRoutes(app, {
      deal: { findMany }, user: { findMany: async () => [] },
      fieldPermission: { findMany: async () => [] }, manualShare: { findMany: async () => [] },
      orgWideDefault: { findFirst: async () => null }, sharingRule: { findMany: async () => [] },
    } as never);
    const summary = async () => (await app.inject('/api/v1/forecast?period=2027-01')).json().data;
    expect(await summary()).toMatchObject({
      pipeline: 1000, weighted: 400, openDealCount: 1, omitted: 5000, closed: 75,
      own: { openDealCount: 1, pipelineTotal: 1000, weightedValue: 400, closed: 75 },
      stages: [{ stageId: 'qualified', dealCount: 1, totalAmount: 1000, weightedAmount: 400 }],
      unscheduled: { openDealCount: 1, pipeline: 100.55, weighted: 40.22 },
    });
    const reps = (await app.inject('/api/v1/forecast/rep-summary?periodKey=2027-01')).json().data;
    expect(reps).toMatchObject([{ pipelineTotal: 1000, weighted: 400, omitted: 5000, closed: 75 }]);
    const cutoff = '2027-01-12T15:40:12.000Z';
    const url = '/api/v1/forecast/rep-summary?periodKey=2027-01&wonSince=';
    expect(reps[0]).not.toHaveProperty('wonByCurrency');
    expect((await app.inject(url + cutoff)).json()).toMatchObject({
      wonSince: cutoff, data: [{ wonByCurrency: { USD: 75 } }],
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'WON', actualCloseDate: {
        gte: new Date(cutoff), lte: new Date('2027-01-31T23:59:59.999Z'),
      } }),
    }));
    expect((await app.inject(url + '2027-02-01T00:00:00.000Z')).statusCode).toBe(400);
    expect((await app.inject(url + 'invalid')).statusCode).toBe(400);
    const whatIf = await app.inject({ method: 'POST', url: '/api/v1/forecast/whatif',
      payload: { periodKey: '2027-01', winDealIds: ['big', 'dormant', 'invalid'] } });
    expect(whatIf.json().data).toMatchObject({ applied: { win: [] }, scenario: { weighted: 400, closed: 0 } });
    big.forecastCategory = 'PIPELINE';
    expect(await summary()).toMatchObject({
      pipeline: 6000, weighted: 2400, openDealCount: 2, omitted: 0,
      stages: [{ dealCount: 2, totalAmount: 6000, weightedAmount: 2400 }],
    });
    big.amount = 5000.55;
    expect(await summary()).toMatchObject({ weighted: 2400.22, own: { weighted: 2400.22 },
      stages: [{ weightedAmount: 2400.22 }] });
  } finally {
    await app.close();
  }
});

it('pages a tenant-scoped, versioned baseline with tombstones and explicit null dates only for authenticated services', async () => {
  const app = Fastify();
  const token = 'synthetic-forecast-service-token';
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', token);
  const date = new Date('2027-01-01');
  const row = { ...base, version: 4, expectedCloseDate: null, deletedAt: date, createdAt: date, updatedAt: date };
  const findMany = vi.fn().mockResolvedValueOnce([row, { ...row, id: 'next' }]).mockResolvedValueOnce([]);
  try {
    await registerInternalReportingRoutes(app, { deal: { findMany } } as never);
    const url = '/api/v1/internal/reporting/deals?includeDeleted=true&limit=1';
    const headers = { 'x-service-token': token, 'x-tenant-id': 'tenant' };
    expect((await app.inject(url)).statusCode).toBe(401);
    const page = (await app.inject({ url, headers })).json();
    expect(page).toMatchObject({ hasMore: true, nextCursor: row.id, data: [{
      version: 4, expectedCloseDate: null, deletedAt: date.toISOString(), stageProbability: 40, forecastCategory: 'PIPELINE',
    }] });
    await app.inject({ url: url + '&cursor=' + page.nextCursor, headers });
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { tenantId: 'tenant', deletedAt: {}, id: { gt: row.id } }, orderBy: { id: 'asc' }, take: 2,
    }));
  } finally {
    await app.close();
  }
});


it('applies private sharing before every forecast projection and never upgrades one shared deal to an entire book', async () => {
  const app = Fastify();
  const open = [
    { ...base, id: 'rep-sale', amount: 470 },
    { ...base, id: 'admin-sale', ownerId: 'admin', amount: 980 },
    { ...base, id: 'undated', ownerId: 'admin', expectedCloseDate: null, amount: 100 },
  ];
  const won = [{ ...base, id: 'sold', ownerId: 'admin', amount: 73, status: 'WON' }];
  const shares: { recordId: string; granteeType: string; granteeId: string; accessLevel: string }[] = [];
  let hierarchy = true;
  let blocked = '';
  let role = 'FINANCE';
  let sub = 'viewer';
  let permissions = ['deals:read'];
  const findMany = vi.fn(async ({where}) => {
    expect(where).toMatchObject({tenantId:'tenant', isWorkspaceSample:false, AND:[expect.any(Object)]});
    return where.status === 'WON' ? won : where.OR ? open : open.slice(0, 2);
  });
  const quotas = vi.fn(async () => []);
  app.addHook('preHandler', async req => {
    Object.assign(req, { user: { tenantId: 'tenant', sub, roles: [role], permissions } });
  });
  await registerForecastRoutes(app, {
    deal: { findMany }, user: { findMany: async () => [] }, quota: {findMany: quotas},
    fieldPermission: { findMany: async () => blocked ? [{field: blocked, canRead: false}] : [] },
    manualShare: { findMany: async () => shares },
    orgWideDefault: { findFirst: async () => ({accessLevel:'PRIVATE', grantHierarchyAccess:hierarchy}) },
    sharingRule: { findMany: async () => [] },
  } as never);
  const get = async (path = '') => (await app.inject('/api/v1/forecast' + path)).json();
  try {
    for (role of ['FINANCE','CUSTOMER_SUCCESS','READ_ONLY']) {
      expect((await get()).data).toMatchObject({pipeline:0, closed:0, stages:[], unscheduled:{pipeline:0}});
      expect(await get('/rep-summary')).toMatchObject({data:[], scopedOwners:['viewer']});
      expect((await get('/hierarchy')).data.tree).toEqual([]);
    }
    shares.push({recordId:'admin-sale', granteeType:'USER', granteeId:sub, accessLevel:'READ'});
    expect((await get()).data).toMatchObject({pipeline:980, closed:0, unscheduled:{pipeline:0}});
    expect(await get('/rep-summary')).toMatchObject({data:[{ownerId:'admin', pipelineTotal:980}], scopedOwners:['viewer']});
    await get('/attainment?userId=admin');
    expect(quotas).toHaveBeenCalledWith({where: expect.objectContaining({userId:'admin',AND:[{userId:{in:['viewer']}}]})});
    const scenario = await app.inject({method:'POST', url:'/api/v1/forecast/whatif',
      payload:{winDealIds:['admin-sale','rep-sale']}});
    expect(scenario.json().data).toMatchObject({applied:{win:['admin-sale']}, scenario:{closed:980}});
    shares.length = 0;
    sub = 'manager';
    role = 'SALES_MANAGER';
    permissions = ['deals:read:team'];
    expect((await get('/hierarchy')).data.tree).toMatchObject([{userId:'manager',rolledUp:{pipeline:470}}]);
    hierarchy = false;
    expect((await get()).data.pipeline).toBe(0);
    sub = 'rep';
    role = 'SALES_REP';
    permissions = ['deals:read:own'];
    expect((await get()).data.pipeline).toBe(470);
    for (blocked of ['amount','currency','aiWinProbability','expectedCloseDate']) {
      findMany.mockClear();
      expect((await app.inject('/api/v1/forecast')).statusCode).toBe(403);
      expect(findMany).not.toHaveBeenCalled();
    }
    sub = 'admin';
    role = 'ADMIN';
    permissions = ['*'];
    expect((await get()).data).toMatchObject({pipeline:1450, closed:73, unscheduled:{pipeline:100}});
  } finally {
    await app.close();
  }
});
