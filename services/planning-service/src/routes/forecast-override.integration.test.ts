import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/planning-client/index.js';
import type { PlanningPrisma } from '../prisma.js';
import { registerForecastOverrideRoutes } from './forecast-override.routes.js';



const suite = process.env.NEXUS_TEST_PLANNING_DATABASE_URL;
const url = suite ?? process.env.QA_PLANNING_DATABASE_URL;
const fixturePath = suite ? '/nexus_suite_planning_service' : '/qa_planning';
describe.skipIf(!url)('forecast override API on an isolated PostgreSQL database', () => {
  it('keeps the next quarter commitment in January and distinguishes outages from empty results', async () => {
    const target = new URL(url!);
    if (target.hostname !== '127.0.0.1' || target.pathname !== fixturePath || target.search) {
      throw new Error('Expected an isolated planning test database');
    }
    const db = new PrismaClient({ datasources: { db: { url: url! } } });
    const tenantId = randomUUID();
    const app = Fastify();
    app.addHook('onRequest', async req => {
      Object.assign(req, { user: { tenantId, sub: 'manager', roles: ['ADMIN'], permissions: ['*'] } });
    });
    await registerForecastOverrideRoutes(app, db as unknown as PlanningPrisma);
    const api = '/api/v1/forecast-overrides';
    const fetchStub = vi.fn();
    vi.stubGlobal('fetch', (url: string) => url.includes('org-chart') ? Response.json({ data: [] }) : fetchStub(url));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
      const payload = { repId: 'sales', periodKey: '2027-Q1', managerOverride: 950, note: 'Updated timing' };
      expect((await app.inject({ method: 'PUT', url: api, payload })).statusCode).toBe(409);
      await db.forecastSubmission.create({ data: {
        tenantId, ownerId: 'sales', period: payload.periodKey,
        commitAmount: '800', bestCaseAmount: '900', pipelineAmount: '1000',
      } });
      expect((await app.inject({ method: 'PUT', url: api, payload: { ...payload, note: '  ' } })).statusCode).toBe(400);
      const put = await app.inject({ method: 'PUT', url: api, payload });
      expect(put.statusCode, put.body).toBe(200);
      vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
      const get = await app.inject(api + '?periodKey=2027-Q1');
      expect(get.json().data).toMatchObject([{ periodKey: '2027-Q1', overrideValue: '950' }]);
      const team = api + '/team-summary?periodKey=2027-Q1';
      fetchStub.mockResolvedValueOnce(Response.json({ success: true, data: [
        { ownerId: 'sales', ownerName: 'Sales', commitTotal: 600, weightedValue: 500, totalValue: 1000 },
      ] }));
      expect((await app.inject(team)).json().data.reps).toMatchObject([
        { submitted: true, repCommit: 800, override: 950, finalForecast: 950, attainment: null },
      ]);
      fetchStub.mockResolvedValueOnce(Response.json({}, { status: 403 }));
      expect((await app.inject(team)).statusCode).toBe(403);
      fetchStub.mockRejectedValueOnce(new Error('CRM offline'));
      expect((await app.inject(team)).statusCode).toBe(503);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      await app.close();
      await db.forecastOverride.deleteMany({ where: { tenantId } });
      await db.forecastReview.deleteMany({ where: { submission: { tenantId } } });
      await db.forecastSubmission.deleteMany({ where: { tenantId } });
      await db.$disconnect();
    }
  }, 20000);
});
