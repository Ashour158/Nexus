import { ratesService } from '../lib/currency.js';
import { normalizeDealEvent, createForecastRollupService } from '../services/forecast-rollup.service.js';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/planning-client/index.js';
import { registerForecastOverrideRoutes } from './forecast-override.routes.js';
import { registerForecastHierarchyRoutes } from './forecast-hierarchy.routes.js';
import { registerQuotaRoutes } from './quota.routes.js';
import { createForecastHierarchyService } from '../services/forecast-hierarchy.service.js';
import { createQuotaService } from '../services/quota.service.js';

const suite = process.env.NEXUS_TEST_PLANNING_DATABASE_URL;
const url = suite ?? process.env.QA_PLANNING_DATABASE_URL;
const fixturePath = suite ? '/nexus_suite_planning_service' : '/qa_planning';
it.skipIf(!url)('audits a monthly target, scopes delegated reads and freezes source amounts, FX and historical hierarchy', async () => {
  const target = new URL(url!);
  if (target.hostname !== '127.0.0.1' || target.pathname !== fixturePath || target.search) throw Error('Expected an isolated planning test database');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const period = '2099-01';
  const app = Fastify();
  let permissions = ['*'];
  let moved = false;
  let missing = false;
  const owned = [{ userId: 'a', name: 'Rep A' }, { userId: 'b', name: 'Rep B' }];
  const deal = { ownerId: 'a', closed: 145, pipelineTotal: 125000, weighted: 75000, aiWeighted: 70000, bestCaseTotal: 700, commitTotal: 500 };
  vi.stubGlobal('fetch', async (path: string) => Response.json(path.includes('org-chart') ? {
    data: [{ userId: 'mgr', directReports: moved ? [] : owned }, { userId: 'other', directReports: moved ? owned : [] }],
  } : {
    data: [{ ...deal, excludedFx: { open: 0, won: missing ? 1 : 0 } }, { ...deal, ownerId: 'other' }, { ...deal, ownerId: '' }],
    baseCurrency: 'EGP', asOf: new Date().toISOString(), fxAsOf: new Date().toISOString(), fxRates: { EUR: moved ? '65' : '55' },
  }));
  app.addHook('onRequest', async req => { Object.assign(req, { user: { tenantId, sub: 'mgr', permissions, roles: ['ADMIN'] } }); });
  await registerQuotaRoutes(app, createQuotaService(db));
  await registerForecastOverrideRoutes(app, db);
  await registerForecastHierarchyRoutes(app, createForecastHierarchyService(db));
  const summary = '/api/v1/forecast-overrides/team-summary?periodKey=' + period;
  const read = async () => (await app.inject(summary)).json().data;
  const hierarchy = async () => (await app.inject('/api/v1/forecasts/hierarchy?period=' + period)).json().data;
  try {
    await db.quotaPlan.create({ data: { name: 'Legacy', tenantId, year: 2099, quarter: 1, currency: 'EGP',
      targets: { create: { tenantId, ownerId: 'a', targetValue: 1000, currency: 'EGP' } } } });
    expect((await read()).reps[0].quota).toBeNull();
    expect((await app.inject(summary.replace(period,'2099-Q1'))).json().data.reps[0].quota).toBe(1000);
    for (const ownerId of ['a','b']) {
      const created = await app.inject({ url: '/api/v1/quotas', method: 'POST', payload: { period, ownerId, targetAmount: '100.00', currency: 'EGP' } });
      expect(created.statusCode, created.body).toBe(201);
    }
    const initial = await read();
    expect(initial.reps.find((r: { repId: string }) => r.repId === 'a')).toMatchObject({ attainment: 145 });
    const zero = initial.reps.find((r: { repId: string }) => r.repId === 'b');
    expect(zero).toMatchObject({ quota: 100, actual: 0, attainment: 0 });
    const quota = '/api/v1/quotas/' + zero.quotaId;
    const patch = () => app.inject({ method: 'PATCH', url: quota, payload: { targetAmount: '120.03' } });
    expect((await patch()).statusCode).toBe(200);
    expect((await app.inject(quota + '/history')).json().data).toMatchObject([{ actorId: 'mgr', before: { targetAmount: '100' }, after: { targetAmount: '120.03' } }, { actorId: 'mgr' }]);
    missing = true;
    expect((await read()).reps[0]).toMatchObject({ actual: null, attainment: null });
    missing = false;
    permissions = ['deals:read:own'];
    expect((await app.inject(summary)).statusCode).toBe(403);
    permissions = ['deals:read:team','reports:read:team'];
    expect((await read()).reps.map((r: { repId: string }) => r.repId)).toEqual(['a','b']);
    expect((await hierarchy()).grandTotal).toMatchObject({ quota: '220.03', pipeline: '125000.00', weighted: '75000.00', repCount: 2 });
    permissions = ['*'];
    await db.forecastSubmission.create({ data: { tenantId, ownerId: 'a', period, commitAmount: 600, bestCaseAmount: 800, pipelineAmount: 900 } });
    expect((await app.inject({ method: 'PUT', url: '/api/v1/forecast-overrides', payload: { repId: 'a', periodKey: period, managerOverride: 710 } })).statusCode).toBe(200);
    const frozen = await app.inject({ method: 'POST', url: '/api/v1/forecasts/freeze', payload: { period } });
    expect(frozen.statusCode, frozen.body).toBe(200);
    const rates = vi.spyOn(ratesService, 'convertToBase').mockResolvedValue({
      resolved: true, baseCurrency: 'EGP', baseAmount: 145, fxAsOf: '2099-01-01T00:00:00Z',
    });
    const event = normalizeDealEvent('deal.won', tenantId, {
      ownerId: 'a', dealId: 'win', dealVersion: 10, expectedCloseDate: '2098-12-15', amount: 145,
    }, '2099-01-10T10:00:00Z')!;
    const rollup = createForecastRollupService(db);
    await rollup.apply(event);
    rates.mockResolvedValue({ resolved: true, baseCurrency: 'EGP', baseAmount: 290, fxAsOf: '2099-01-20T00:00:00Z' });
    await rollup.apply(event);
    await rollup.apply({ ...event, ownerId: 'other', sourceVersion: 9 });
    const aggregate = await db.forecastAggregate.findFirst({ where: { tenantId, ownerId: 'a', period: '2099-Q1' } });
    expect(aggregate?.wonDealCount).toBe(1);
    expect(Number(aggregate?.closedWonAmount)).toBe(145);
    moved = true;
    deal.closed = 250;
    expect((await read()).reps[0]).toMatchObject({ repCommit: 600, finalForecast: 710, actual: 145 });
    expect((await hierarchy()).tree[0]).toMatchObject({ userId: 'mgr', rolledUp: { commit: '710.00', quota: '220.03' } });
    expect((await db.forecastFreeze.findFirst({ where: { tenantId } }))?.ledger).toMatchObject({ fxRates: { EUR: '55' } });
    expect((await patch()).statusCode).toBe(409);
    permissions = ['deals:read:team','reports:read:team'];
    expect((await read()).reps).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await app.close();
    const where = { tenantId };
    await db.forecastFreeze.deleteMany({ where });
    await db.dealForecastState.deleteMany({ where });
    await db.forecastAggregate.deleteMany({ where });
    await db.quotaChange.deleteMany({ where });
    await db.quota.deleteMany({ where });
    await db.quotaPlan.deleteMany({ where });
    await db.forecastSubmission.deleteMany({ where });
    await db.forecastOverride.deleteMany({ where });
    await db.$disconnect();
  }
}, 30000);
