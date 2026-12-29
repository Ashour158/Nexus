import type { JwtPayload } from '@nexus/shared-types';
import { personalProgress, readLedger, freezeLedger } from '../services/forecast-ledger.js';
import { buildHierarchy } from '../services/forecast-hierarchy.service.js';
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
    fxEvidence: { EUR: { rate: moved ? '65' : '55', source: 'treasury', effectiveFrom: '2026-01-01', effectiveTo: null } },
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
    const rep = {tenantId, sub:'a', roles:['SALES_REP'], permissions:['deals:read']} as unknown as JwtPayload;
    const personal = await personalProgress(db,rep,period,'Bearer synthetic');
    expect(personal).toMatchObject({actual:145,quota:100,attainment:145,weighted:75000});
    for (const field of ['reps','chart','overrideNote','repId','exceptions']) expect(personal).not.toHaveProperty(field);
    await expect(personalProgress(db,{...rep,permissions:[]},period,'')).rejects.toThrow('Deal access required');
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
    expect((await app.inject({ method: 'PUT', url: '/api/v1/forecast-overrides', payload: { repId: 'a', periodKey: period, managerOverride: 710, note: 'Confirmed expansion' } })).statusCode).toBe(200);
    const preflight = await read();
    expect(preflight.reps[0]).toMatchObject({ repCommit: 600, adjustmentDelta: 110, finalForecast: 710,
      adjustedBy: 'mgr', adjustedAt: expect.any(String), overrideNote: 'Confirmed expansion' });
    expect(preflight.coverageCheck.missing).toContainEqual(expect.objectContaining({ repId: 'b', gaps: ['submission'] }));
    const freeze = (exceptions: unknown[]) => app.inject({ method: 'POST', url: '/api/v1/forecasts/freeze', payload: { period, exceptions } });
    expect((await freeze([])).statusCode).toBe(409);
    const exceptions = preflight.coverageCheck.missing.map(({ key }: { key: string }) => ({ key, reason: 'Approved leave' }));
    const frozen = await freeze(exceptions);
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
    expect((await db.forecastFreeze.findFirst({ where: { tenantId } }))?.ledger).toMatchObject({
      fxRates: { EUR: '55' }, fxEvidence: { EUR: { rate: '55', source: 'treasury', effectiveFrom: '2026-01-01' } },
    });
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
    await db.forecastReview.deleteMany({ where: { submission: { tenantId } } });
    await db.forecastSubmission.deleteMany({ where });
    await db.forecastOverride.deleteMany({ where });
    await db.$disconnect();
  }
}, 30000);

it.skipIf(!url)('preserves three monthly books under a multi-level transfer and reconciles owner detail during projection failures',async () => {
  const target = new URL(url!);
  if (target.hostname !== '127.0.0.1' || target.pathname !== fixturePath || target.search) throw Error('Use isolated planning');
  const db = new PrismaClient({datasources:{db:{url}}});
  const tenantId=randomUUID();
  const admin = { tenantId, sub:'vp', permissions:['*'],roles:['ADMIN'] } as JwtPayload;
  const manager = (sub:string) => ({...admin,sub,permissions:['reports:read:team','deals:read:team']});
  const periods = ['2025-10','2025-11','2025-12'];
  let revision=0;
  let outage='';
  const fetcher=vi.fn(async (url:string) => {
    const org=url.includes('org-chart');
    if ((outage==='org' && org) || (outage==='crm' && !org)) return new Response(null,{status:503});
    if (org) return Response.json({ data:[{ userId:'vp',directReports:[
      {userId:'east', directReports:revision===0 ? [{userId:'seller'}] : []},
      {userId:'west', directReports:revision===0 ? [{userId:'peer'}] : [{userId:'peer'},{userId:'seller'}]},
    ]}] });
    const row = { excludedFx: {open:0,won:0}, closed:145+revision, wonByCurrency:{EUR:2, EGP:40}, pipelineTotal:200, weighted:90, commitTotal:80, bestCaseTotal:100, aiWeighted:50 };
    return Response.json({
      wonSince: new URL(url).searchParams.get('wonSince'),
      asOf:new Date(Date.now()-(outage==='delay'?600000:0)).toISOString(),
      fxAsOf:outage==='fx'?null:new Date().toISOString(),baseCurrency:outage==='fx'?null:'EGP',
      fxRates:{EUR:String(51+revision)},data:[{...row,ownerId:'seller'},{...row,ownerId:'peer'}],
    });
  });
  vi.stubGlobal('fetch',fetcher);
  const live = (key:string) => readLedger(db,admin,key,'Bearer scoped',true);
  try {
    for (const period of periods) {
      await db.forecastSubmission.create({ data:{tenantId,period,ownerId:'seller',commitAmount:600+revision,bestCaseAmount:700,pipelineAmount:900} });
      await db.forecastOverride.create({ data:{tenantId,periodKey:period,repId:'seller',managerId:revision?'west':'east',originalValue:600+revision,overrideValue:710+revision} });
      const exceptions = (await live(period)).coverageCheck.missing.map(({ key }) => ({ key, reason: 'Historical migration' }));
      await freezeLedger(db,admin,period,'Bearer scoped',exceptions);
      revision++;
    }
    outage='crm';
    fetcher.mockClear();
    for (const [index,period] of periods.entries()) {
      const ledger=await live(period);
      const root=buildHierarchy(ledger).tree[0]!;
      expect(ledger.fxRates).toEqual({EUR:String(51+index)});
      expect(ledger.reps[0]).toMatchObject({repId:'seller',repCommit:600+index,finalForecast:710+index,adjustmentDelta:110,actual:145+index});
      expect(Number(root.rolledUp.commit)).toBe(ledger.reps.reduce((sum,row)=>sum+row.finalForecast!,0));
      expect(Number(root.rolledUp.actual)).toBe(ledger.reps.reduce((sum,row)=>sum+row.actual!,0));
      expect(root.directReports.find(node=>node.directReports.some(rep=>rep.userId==='seller'))?.userId).toBe(index?'west':'east');
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect((await readLedger(db,manager('east'),'2025-10','token')).reps).toHaveLength(0);
    expect((await readLedger(db,manager('west'),'2025-10','token')).reps.map(row=>row.repId)).toEqual(['peer']);
    expect((await readLedger(db,manager('west'),'2025-11','token')).reps).toHaveLength(2);
    // All three snapshots were imported after close. Only the synthetic
    // pre-close capture can participate in a historical evaluation.
    const measured = (jwt: JwtPayload) => readLedger(db,jwt,'2025-10','token',true,true);
    expect((await measured(admin)).accuracyUnavailable).toContain('before the period closed');
    await db.forecastFreeze.updateMany({where:{tenantId,period:'2025-10'},data:{createdAt:new Date('2025-10-15T00:00:00Z')}});
    expect((await measured(admin)).accuracyUnavailable).toContain('could not be loaded');
    outage = '';
    expect((await measured(admin)).accuracy).toMatchObject({
      wonSince:'2025-10-15T00:00:00.000Z', excluded:1, won:148, wonAtFrozenRates:142,
      sellerAbsoluteError:452,managerAbsoluteError:562,sellerWape:305.41,managerWape:379.73,
      rows:[{repId:'seller',wonAtFrozenRates:142,sellerDelta:452,managerDelta:562}],
    });
    expect((await measured(manager('west'))).accuracyUnavailable).toContain('reporting scope');
    expect((await measured(manager('east'))).accuracy).toBeNull();
    outage = 'fx';
    expect((await measured(admin)).accuracyUnavailable).toContain('exchange rates');
    outage = 'delay';
    expect((await measured(admin)).accuracy).toBeNull();
    outage = 'crm';
    expect((await live('2026-01')).degradedReasons).toContain('CRM unavailable');
    outage='org';
    await expect(readLedger(db,manager('west'),'2026-01','token')).rejects.toMatchObject({statusCode:503});
    outage='fx';
    expect((await live('2026-01')).reps[0]!.actual).toBeNull();
    outage='delay';
    expect((await live('2026-01')).degradedReasons.join()).toContain('delayed');
    await expect(freezeLedger(db,admin,'2026-01','token')).rejects.toMatchObject({statusCode:409});
    outage='';
    const current=await live('2026-01');
    expect(current.totals.managerTotal).toBe(Number(buildHierarchy(current).grandTotal.commit));
    expect(buildHierarchy(current).grandTotal.actual).toBe('296.00');
  } finally {
    vi.unstubAllGlobals();
    const where={tenantId};
    await db.forecastFreeze.deleteMany({where});
    await db.forecastOverride.deleteMany({where});
    await db.forecastReview.deleteMany({ where: { submission: { tenantId } } });
    await db.forecastSubmission.deleteMany({where});
    await db.$disconnect();
  }
},30000);
