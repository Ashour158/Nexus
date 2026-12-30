import {registerFieldHistoryRoutes} from './field-history.routes.js';
import {registerCoreLoopRoutes} from './core-loop.routes.js';
import {registerAccountsRoutes} from './accounts.routes.js';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { registerRecordVisibility } from './record-visibility.routes.js';
import { registerDealsRoutes } from './deals.routes.js';

const team = vi.hoisted(() => new Map<string, string[]>());
vi.mock('../lib/team-resolver.js', () => ({
  resolveTeamMemberIds: async (userId: string) => [userId, ...(team.get(userId) ?? [])],
}));

vi.mock('@nexus/cache', () => ({
  getSharedCache: () => ({ cacheAside: async (_key: string, load: () => Promise<unknown>) => load() }),
}));

const url = process.env.QA_CRM_DATABASE_URL;
describe.skipIf(!url)('sales dashboard HTTP snapshot on a QA database', () => {
  it('includes older authorized deals, isolates tenants and totals only open deals by currency', async () => {
    const target = new URL(url!);
    if (!['postgresql:', 'postgres:'].includes(target.protocol)
      || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
      || !/^\/qa_[a-z0-9_]+$/.test(target.pathname)
      || [...target.searchParams.keys()].some(key => !['schema', 'connection_limit'].includes(key))) {
      throw new Error('QA_CRM_DATABASE_URL must point at a local qa_ database');
    }
    const db = new PrismaClient({
      datasources: { db: { url: url! } },
      log: [{ emit: 'event', level: 'query' }],
    });
    let bindings = 0;
    const reads: string[] = [];
    db.$on('query', ({ query }) => {
      if (query.startsWith('SELECT set_config(')) bindings++;
      if (/^SELECT .*FROM (?:"public"\.)?"Deal"/.test(query)) reads.push(query);
    });
    const tenantId = 'qa-' + randomUUID();
    const otherTenant = 'qa-' + randomUUID();
    const ownerId = 'rep-' + randomUUID();
    const tenants = { tenantId: { in: [tenantId, otherTenant] } };
    let actingId = ownerId;
    const app = Fastify();
    app.addHook('preHandler', async request => {
      const actor = process.env.QA_INSPECTION_LOAD === '1' && typeof request.headers['x-qa-rep'] === 'string'
        ? request.headers['x-qa-rep'] : actingId;
      Object.assign(request, { user: { tenantId, sub: actor, email: 'rep@example.test', roles: ['REP'], permissions: ['accounts:read:own',actor === ownerId || actor.startsWith('load-') ? 'deals:read:own' : 'deals:read:team'] } });
    });
    async function recordsFor(tenantId: string) {
      const account = await db.account.create({ data: { tenantId, ownerId, name: 'QA Company', tags: [] } });
      const pipeline = await db.pipeline.create({ data: { tenantId, name: 'QA Sales', currency: 'EGP' } });
      const stage = await db.stage.create({ data: { tenantId, name: 'Discovery', pipelineId: pipeline.id, order: 0 } });
      return { tenantId, ownerId, accountId: account.id, pipelineId: pipeline.id, stageId: stage.id, tags: [], competitors: [] };
    }
    try {
      registerRecordVisibility(app, db as never);
      await registerDealsRoutes(app, db as never, { publish: vi.fn() } as never);
      await registerFieldHistoryRoutes(app,db as never);
      await registerCoreLoopRoutes(app,db as never,{publish:vi.fn()} as never);
      await registerAccountsRoutes(app,db as never,{publish:vi.fn()} as never);
      const base = await recordsFor(tenantId);
      const other = await recordsFor(otherTenant);
      await db.deal.createMany({ data: [
        ...Array.from({ length: 100 }, (_, i) => ({
          ...base, name: 'Recent ' + i, currency: 'EGP', amount: '100.01', updatedAt: new Date('2026-12-16'),
        })),
        { ...base, name: 'Old renewal', currency: 'EGP', amount: 440000, updatedAt: new Date('2024-03-19') },
        { ...base, name: 'US deal', currency: 'USD', amount: 2500, aiScoredAt: new Date(), aiWinProbability: 0.32, aiInsights: { lowData: false, sampleSize: 180 } },
        { ...base, name: 'Won deal', currency: 'EGP', amount: 50000, status: 'WON' },
        { ...base, name: 'Hidden sample', currency: 'USD', amount: 90000, isWorkspaceSample: true },
        { ...base, name: 'Dormant', currency: 'USD', amount: 90000, status: 'DORMANT' },
        { ...base, name: 'Other rep', ownerId: 'unrelated', currency: 'USD', amount: 999999 },
        { ...other, name: 'Other tenant', currency: 'USD', amount: 999999 },
      ] });
      reads.length = 0;
      const response = await app.inject({ method: 'GET', url: '/api/v1/deals?view=salesSnapshot&limit=100' });
      // Regression guard: crossing a register page must not trigger a count,
      // another offset query or hydration of the whole deal.
      expect(reads).toHaveLength(1);
      expect(reads[0]).not.toMatch(/COUNT\(|"meddicicData"|"customFields"/);
      expect(response.statusCode, response.payload.slice(0, 200)).toBe(200);
      const { data } = response.json();
      expect(data.total).toBe(103);
      const scored = data.data.find((d: { name: string }) => d.name === 'US deal');
      expect(scored).toMatchObject({ aiWinProbability: 0.32, aiLowData: false });
      expect(scored).not.toHaveProperty('aiInsights');
      expect(scored).not.toHaveProperty('territoryId');
      expect(data.openTotals).toEqual({ EGP: 450001, USD: 2500 });
      // The deployed client binds RLS in an interactive transaction. Check
      // actual SQL rather than counting mock calls or timing a local machine.
      const scopedApp = Fastify();
      scopedApp.addHook('preHandler', (request, _reply, done) => {
        Object.assign(request, { user: { tenantId, sub: ownerId, roles: ['REP'],
          permissions: ['accounts:read:own', 'deals:read:own'] } });
        runInTenantScope({ tenantId }, done);
      });
      const scoped = createTenantScopedClient(db, { onMissingTenant: 'throw' });
      try {
        await registerDealsRoutes(scopedApp, scoped as never, { publish: vi.fn() } as never);
        const readScoped = (suffix = '') =>
          scopedApp.inject({ method: 'GET', url: '/api/v1/deals?view=salesSnapshot&page=1&limit=100' + suffix });
        bindings = 0;
        const portfolio = await readScoped();
        expect(portfolio.statusCode, portfolio.payload.slice(0, 160)).toBe(200);
        expect(portfolio.json().data).toEqual(data);
        expect(bindings).toBe(1);
        bindings = 0;
        const dashboard = await readScoped('&projection=dashboard');
        expect(dashboard.statusCode).toBe(200);
        expect(dashboard.json().data.data.every((deal: { accountName?: string }) => deal.accountName === 'QA Company')).toBe(true);
        expect(bindings).toBe(2);
        const deny = await db.fieldPermission.create({ data: {
          tenantId, roleName: 'REP', module: 'deal', field: 'amount', canRead: false, canEdit: false,
        } });
        const restricted = await readScoped();
        expect(restricted.json().data.openTotals).toEqual({});
        expect(restricted.payload).not.toContain('"amount":');
        await db.fieldPermission.delete({ where: {id: deny.id} });
      } finally {
        await scopedApp.close();
      }
      const reportUrl = '/api/v1/deals?view=salesSnapshot&projection=report';
      const report = await app.inject({ method: 'GET', url: reportUrl });
      expect(report.json().data.openTotals).toEqual(data.openTotals);
      expect(report.json().data.data.map((row: { id: string }) => row.id))
        .toEqual(data.data.map((row: { id: string }) => row.id));
      const shared: Record<string, unknown> = { ...scored, accountName: 'QA Company', reportingAmount: null, reportingCurrency: null };
      for (const key of ['version', 'isRenewal', 'contractEndDate', 'aiLowData', 'aiWinProbability', 'aiScoredAt']) {
        delete shared[key];
      }
      expect(report.json().data.data.find((row: { id: string }) => row.id === scored.id)).toEqual(shared);
      expect(report.payload).not.toMatch(/aiInsights|aiWinProbability|territoryId/);
      const names = data.data.map((d: { name: string }) => d.name);
      expect(new Set(names).size).toBe(103);
      expect(names).toContain('Old renewal');
      expect(names).not.toContain('Other tenant');
      expect(names).not.toContain('Other rep');
      for (const [currency, pipeline] of Object.entries(data.openTotals)) {
        const response = await app.inject({ method: 'GET', url: '/api/v1/deals/executive-summary?currency=' + currency });
        expect(response.json().data).toMatchObject({ currency, pipeline, currencies: ['EGP', 'USD'] });
      }
      const inaccessible = await db.deal.findFirstOrThrow({ where: { tenantId, ownerId: 'unrelated' } });
      const denied = await app.inject({ method: 'GET', url: '/api/v1/deals/' + inaccessible.id + '/scoring-insights' });
      expect(denied.statusCode).toBe(403);
      actingId = 'manager';
      team.set(actingId, [ownerId]);
      const managed = await app.inject({ method: 'GET', url: '/api/v1/deals?view=salesSnapshot' });
      // The manager can read the team's deals, but only owns personal accounts.
      expect((await app.inject({ method: 'GET', url: reportUrl })).payload).not.toContain('QA Company');
      expect(managed.json().data.openTotals).toEqual({ EGP: 450001, USD: 2500 });
      const summary = await app.inject({ method: 'GET', url: '/api/v1/deals/executive-summary?currency=EGP' });
      expect(summary.json().data).toMatchObject({ totalRevenue: 50000, pipeline: 450001 });
      actingId = ownerId;
      for (const [module, field] of [['account', 'name'], ['deal', 'accountId']] as const) {
        const mask = await db.fieldPermission.create({ data: { tenantId, module, roleName: 'REP', field, canRead: false, canEdit: false } });
        const scopedReport = await app.inject({ method: 'GET', url: reportUrl });
        expect(scopedReport.statusCode).toBe(200);
        expect(scopedReport.payload).not.toContain('QA Company');
        await db.fieldPermission.delete({ where: { id: mask.id } });
      }
      if (process.env.QA_INSPECTION_LOAD === '1') {
        const owners = Array.from({length:500}, () => 'load-' + randomUUID());
        for (let start = 0; start < owners.length; start += 50) {
          await db.deal.createMany({ data: owners.slice(start,start+50).flatMap(id =>
            Array.from({length:20}, (_,i) => ({ ...base, ownerId:id, name:'Option '+i, amount:'1.125', currency:'KWD' }))) });
        }
        for (const size of [50,100,250,500]) {
          const times = await Promise.all(owners.slice(0,size).map(async id => {
            const start = performance.now();
            const result = await app.inject({method:'GET',url:'/api/v1/deals?view=salesSnapshot&projection=inspection',
              headers:{'x-qa-rep':id}});
            expect(result.statusCode).toBe(200);
            const payload = result.json().data;
            expect(payload.total).toBe(20);
            expect(payload.data.every((d:{ownerId:string}) => d.ownerId === id)).toBe(true);
            expect(payload.openTotals.KWD).toBe(22.5);
            return performance.now()-start;
          }));
          times.sort((a,b) => a-b);
          console.info('inspection burst',size,'p95 ms',Math.round(times[Math.ceil(size*.95)-1]!));
        }
      }
      const labelUrl = '/api/v1/accounts/reference-labels?ids='+base.accountId+','+other.accountId;
      const labels = await app.inject({method:'GET',url:labelUrl});
      expect(labels.json()).toEqual({success:true,data:[{id:base.accountId,name:'QA Company'}]});
      const visibility = async (id: string) => {
        const response = await app.inject({method:'GET',url:'/api/v1/deals/'+id+'/visibility'});
        expect(response.statusCode).toBe(200);
        expect(response.headers['cache-control']).toContain('no-store');
        return response.json();
      };
      const targetDeal = await db.deal.findFirstOrThrow({where:{tenantId,name:'Old renewal'}});
      expect(await visibility(targetDeal.id)).toEqual({ success:true, data:{ readable:true } });
      for (const name of ['Other rep', 'Other tenant']) {
        const outside = await db.deal.findFirstOrThrow({where:{...tenants,name}});
        expect(await visibility(outside.id)).toEqual({ success:true, data:{ readable:false } });
      }
      expect(await visibility('missing')).toEqual({ success:true, data:{ readable:false } });
      const weekStart = new Date();
      weekStart.setUTCHours(0,0,0,0);
      weekStart.setUTCDate(weekStart.getUTCDate() - (weekStart.getUTCDay()+6)%7 - 7);
      await db.dealWeeklySnapshot.create({data:{tenantId, dealId:targetDeal.id, weekStart,
        ownerAtCapture:'previous-private-owner',
        stageId:targetDeal.stageId, stageName:'Proposal', amount:'439999.123', currency:'KWD',
        probability:50, status:'OPEN'}});
      const inspection = '/api/v1/deals?view=salesSnapshot&projection=inspection';
      const comparison = (await app.inject({method:'GET',url:inspection})).payload;
      expect(comparison).toContain('439999');
      expect(comparison).toContain('"ownerChanged":true');
      expect(comparison).not.toContain('previous-private-owner');
      expect(comparison).toContain('"createdAfterWeek":true');
      for (const [field, derived] of [['createdAt','createdAfterWeek'], ['ownerId','ownerChanged']] as const) {
        const mask = await db.fieldPermission.create({data:{
          tenantId, module:'deal', roleName:'REP', field, canRead:false, canEdit:false,
        }});
        const restricted = await app.inject({method:'GET',url:inspection});
        expect(restricted.statusCode).toBe(200);
        expect(restricted.payload).not.toContain('"' + derived + '"');
        expect(restricted.payload).not.toContain('previous-private-owner');
        await db.fieldPermission.delete({where:{id:mask.id}});
      }
      expect((await app.inject({method:'GET',url:inspection+'&weeks=4'})).payload).not.toContain('439999');
      const change = {tenantId,objectType:'deal',objectId:targetDeal.id,fieldName:'amount',changedBy:ownerId};
      await db.fieldChangeLog.create({data:{...change,newValue:'440000'}});
      const history = '/api/v1/history/deal/' + targetDeal.id;
      expect((await app.inject({method:'GET',url:history})).payload).toContain('440000');
      await db.fieldPermission.create({data:{tenantId,module:'deal',roleName:'REP',field:'amount',canRead:false,canEdit:false}});
      await db.fieldChangeLog.create({data:{...change,newValue:'490000'}});
      const masked = await app.inject({ method: 'GET', url: '/api/v1/deals?view=salesSnapshot' });
      expect(masked.json().data.openTotals).toEqual({});
      expect(masked.json().data.total).toBe(103);
      const maskedReport = await app.inject({ method: 'GET', url: reportUrl });
      expect(maskedReport.json().data.openTotals).toEqual({});
      expect(maskedReport.payload).not.toMatch(/439999|440000|490000|"amount":/);
      for (const url of [inspection,history,history+'?field=amount','/api/v1/deals/'+targetDeal.id+'/history',
        '/api/v1/deals/'+targetDeal.id+'/field-history','/api/v1/deals/'+targetDeal.id+'/audit',
        '/api/v1/deals/'+targetDeal.id+'/outbox','/api/v1/deals/export','/api/v1/deals?view=salesSnapshot',
        '/api/v1/accounts/'+base.accountId+'/deals']) {
        const restricted = await app.inject({method:'GET',url});
        expect(restricted.statusCode,url+' '+restricted.payload.slice(0,100)).toBe(200);
        expect(restricted.payload,url).not.toMatch(/439999|440000|490000|"amount":/);
      }
    } finally {
      team.clear();
      await app.close();
      try {
        await db.$transaction([
          db.fieldPermission.deleteMany({where:tenants}),
          db.fieldChangeLog.deleteMany({where:tenants}),
          db.dealWeeklySnapshot.deleteMany({where:tenants}),
          db.deal.deleteMany({ where: tenants }),
          db.stage.deleteMany({ where: tenants }),
          db.pipeline.deleteMany({ where: tenants }),
          db.account.deleteMany({ where: tenants }),
        ]);
      } finally { await db.$disconnect(); }
    }
  }, process.env.QA_INSPECTION_LOAD === '1' ? 240000 : 30000);
});
