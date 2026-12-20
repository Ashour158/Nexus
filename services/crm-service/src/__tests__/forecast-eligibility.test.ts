import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { registerForecastRoutes } from '../routes/forecast.routes.js';
import { registerInternalReportingRoutes } from '../routes/internal-reporting.routes.js';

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
    Object.assign(req, { user: { tenantId: 'tenant', sub: 'rep', permissions: ['*'] } });
  });
  try {
    await registerForecastRoutes(app, { deal: { findMany }, user: { findMany: async () => [] } } as never);
    const summary = async () => (await app.inject('/api/v1/forecast?period=2027-01')).json().data;
    expect(await summary()).toMatchObject({
      pipeline: 1000, weighted: 400, openDealCount: 1, omitted: 5000, closed: 75,
      own: { openDealCount: 1, pipelineTotal: 1000, weightedValue: 400, closed: 75 },
      stages: [{ stageId: 'qualified', dealCount: 1, totalAmount: 1000, weightedAmount: 400 }],
      unscheduled: { openDealCount: 1, pipeline: 100.55, weighted: 40.22 },
    });
    const reps = (await app.inject('/api/v1/forecast/rep-summary?periodKey=2027-01')).json().data;
    expect(reps).toMatchObject([{ pipelineTotal: 1000, weighted: 400, omitted: 5000, closed: 75 }]);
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
