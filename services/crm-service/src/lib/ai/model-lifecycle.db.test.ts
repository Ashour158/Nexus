import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { PERMISSIONS } from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { registerScoringRoutes } from '../../routes/scoring.routes.js';
import type { CrmPrisma } from '../../prisma.js';
import { retrainModel, scoreLead } from './scoring.service.js';

const url = process.env.NEXUS_TEST_CRM_DATABASE_URL ?? process.env.QA_CRM_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
    !/^\/(qa_[a-z0-9_]+|nexus_suite_crm_service|nexus_crm|nexus_verify_crm)$/.test(target.pathname)) {
    throw Error('Expected isolated local CRM database');
  }
}

// Deliberately separable synthetic labels test plumbing and cohort separation,
// not predictive quality on real customer data. No external model provider.
it.skipIf(!url)('trains, activates and restores only the caller tenant’s models with real held-out cohorts', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const client = db as unknown as CrmPrisma;
  const tenantId = randomUUID();
  const otherTenant = randomUUID();
  const ownerId = randomUUID();
  const app = Fastify();
  const principals = {
    reviewer: { tenantId, sub: ownerId, permissions: [PERMISSIONS.SETTINGS.READ, 'deals:read:own'], roles: ['SALES_REP'] },
    outsider: { tenantId: otherTenant, sub: ownerId, permissions: [PERMISSIONS.SETTINGS.READ, 'deals:read:own'], roles: ['SALES_REP'] },
    admin: { tenantId, sub: ownerId, permissions: [PERMISSIONS.SETTINGS.READ, PERMISSIONS.SETTINGS.WRITE] },
    other: { tenantId: otherTenant, sub: randomUUID(), permissions: [PERMISSIONS.SETTINGS.READ, PERMISSIONS.SETTINGS.WRITE] },
    seller: { tenantId, sub: randomUUID(), permissions: [PERMISSIONS.DEALS.READ] },
  };
  app.addHook('preHandler', async request => {
    const principal = principals[request.headers.actor as keyof typeof principals];
    if (principal) Object.assign(request, { user: principal });
  });
  const call = (actor: keyof typeof principals, action = '', payload?: Record<string, string>) =>
    app.inject({ method: action ? 'POST' : 'GET', url: '/api/v1/ai/models' + action, headers: { actor }, payload });
  const where = { tenantId: { in: [tenantId, otherTenant] } };
  try {
    await registerScoringRoutes(app, client);
    const account = await db.account.create({ data: { tenantId, ownerId, name: 'Synthetic' } });
    const pipeline = await db.pipeline.create({ data: { tenantId, name: 'Synthetic' } });
    const stage = await db.stage.create({ data: { tenantId, pipelineId: pipeline.id, name: 'Qualified', order: 1 } });
    const examples = Array.from({ length: 100 }, (_, i) => ({
      createdAt: new Date(Date.UTC(2025, 11, 31 - i)),
      positive: i % 2 === 0,
    }));
    await db.deal.createMany({ data: examples.map(({ createdAt, positive }, i) => ({
      name: 'History ' + i, accountId: account.id, pipelineId: pipeline.id, stageId: stage.id,
      tenantId, ownerId, createdAt, stageEnteredAt: createdAt, status: positive ? 'WON' as const : 'LOST' as const,
      probability: positive ? 100 : 0, meddicicScore: positive ? 95 : 5, dataQualityScore: positive ? 90 : 10,
    })) });
    await db.lead.createMany({ data: examples.map(({ createdAt, positive }, i) => ({
      firstName: 'Synthetic', lastName: 'Lead ' + i, ownerId, tenantId, createdAt,
      status: positive ? 'CONVERTED' as const : 'UNQUALIFIED' as const,
      score: positive ? 95 : 5, dataQualityScore: positive ? 90 : 10,
    })) });
    await db.lead.createMany({ data: examples.slice(0, 50).map(({ createdAt, positive }, i) => ({
      firstName: 'Isolated', lastName: 'Lead ' + i, ownerId: principals.other.sub, tenantId: otherTenant, createdAt,
      status: positive ? 'CONVERTED' as const : 'UNQUALIFIED' as const,
      score: positive ? 95 : 5,
    })) });
    const other = await call('other', '/retrain', { kind: 'lead_conversion' });
    expect(other.statusCode).toBe(200);
    expect(other.json().data).toMatchObject({ trained: true, sampleSize: 40, metrics: { holdout: 10 } });
    expect((await call('seller')).statusCode).toBe(403);
    expect((await call('admin')).json().data).toEqual([]);

    for (const kind of ['deal_win', 'lead_conversion'] as const) {
      const candidate = await retrainModel(client, tenantId, kind, 'candidate');
      expect(candidate).toMatchObject({ trained: true, sampleSize: 80, metrics: { holdout: 20 } });
      expect(await db.aiModel.count({ where: { tenantId, kind, isActive: true } })).toBe(0);
      expect((await call('seller', '/retrain', { kind })).statusCode).toBe(403);
      const activated: string[] = [];
      for (const version of [2, 3]) {
        const fit = await call('admin', '/retrain', { kind });
        expect(fit.statusCode).toBe(200);
        const result = fit.json().data;
        expect(result).toMatchObject({ trained: true, version, sampleSize: 80,
          metrics: { holdout: 20, holdoutPositiveRate: 0.5, baselineBrier: 0.25, mode: 'manual' } });
        expect(result.metrics.holdoutBrier).toBeLessThan(result.metrics.baselineBrier);
        const active = await db.aiModel.findMany({ where: { tenantId, kind, isActive: true } });
        expect(active).toHaveLength(1);
        expect(active[0]?.version).toBe(version);
        activated.push(active[0]!.id);
      }
      // Reverse only the held-out signal. The next fit must remain in
      // history without replacing the active version or its rollback chain.
      const recent = { tenantId, createdAt: { gte: examples[19]!.createdAt } };
      if (kind === 'lead_conversion') {
        for (const status of ['CONVERTED', 'UNQUALIFIED'] as const) {
          const value = status === 'CONVERTED' ? 5 : 95;
          await db.lead.updateMany({ where: { ...recent, status }, data: { score: value, dataQualityScore: value } });
        }
      } else {
        for (const status of ['WON', 'LOST'] as const) {
          const value = status === 'WON' ? 5 : 95;
          await db.deal.updateMany({ where: { ...recent, status }, data: { meddicicScore: value, dataQualityScore: value } });
        }
      }
      const blocked = (await call('admin', '/retrain', { kind })).json().data;
      expect(blocked).toMatchObject({ trained: true, activated: false, version: 4, metrics: { outcomeShift: 0 } });
      expect(blocked.metrics.holdoutBrier).toBeGreaterThan(blocked.metrics.baselineBrier);
      expect(blocked.metrics.activationBlock).toContain('baseline');
      const activeId = activated[1]!;
      expect((await db.aiModel.findFirst({ where: { tenantId, kind, isActive: true } }))?.id).toBe(activeId);
      expect((await call('seller', '/rollback', { activeId })).statusCode).toBe(403);
      expect((await call('other', '/rollback', { activeId })).statusCode).toBe(409);
      const race = await Promise.all([call('admin', '/rollback', { activeId }), call('admin', '/rollback', { activeId })]);
      expect(race.map(response => response.statusCode).sort()).toEqual([200, 409]);
      expect(race.find(response => response.statusCode === 200)?.json().data).toEqual({ kind, restoredVersion: 2 });
      expect((await call('admin', '/rollback', { activeId })).statusCode).toBe(409);
      const versions = await db.aiModel.findMany({ where: { tenantId, kind }, orderBy: { version: 'asc' } });
      expect(versions.map(model => model.isActive)).toEqual([false, true, false, false]);
      expect(versions[1]?.id).toBe(activated[0]);
      expect(versions[2]?.metrics).toMatchObject({ rolledBackBy: ownerId });
    }
    // A fresh projection uses the restored version and cannot displace its own
    // evidence after a terminal transition or change the seller's edit token.
    const lead = await db.lead.create({ data: { tenantId, ownerId, firstName: 'Synthetic', lastName: 'New' } });
    const score = await scoreLead(client, tenantId, lead.id);
    expect(score?.insights.modelVersion).toBe(2);
    const predicted = await db.lead.findUniqueOrThrow({ where: { id: lead.id } });
    expect(predicted.updatedAt).toEqual(lead.updatedAt);
    expect(predicted.aiScoredAt).toBeInstanceOf(Date);
    await db.lead.update({ where: { id: lead.id }, data: { status: 'CONVERTED', convertedAt: new Date() } });
    expect(await scoreLead(client, tenantId, lead.id)).toBeNull();
    expect((await db.lead.findUniqueOrThrow({ where: { id: lead.id } })).aiScoredAt).toEqual(predicted.aiScoredAt);
    const visible = await call('admin');
    expect(visible.json().data).toHaveLength(8);
    expect(visible.body).not.toContain('rolledBackBy');
    expect(visible.body).not.toContain('coefficients');
    expect((await call('other')).json().data).toHaveLength(1);
    const review = (actor: keyof typeof principals) => app.inject({
      method: 'GET', url: '/api/v1/ai/models?outcomes=deals', headers: { actor },
    });
    expect((await review('admin')).statusCode).toBe(403);
    expect((await review('seller')).statusCode).toBe(403);
    const actualCloseDate = new Date(Date.now() - 24 * 3600_000);
    const scored = new Date(actualCloseDate.getTime() - 3600_000);
    await db.deal.createMany({ data: Array.from({ length: 5 }, (_, index) => ({
      name: 'Private outcome ' + index, ownerId: index === 3 ? principals.seller.sub : ownerId,
      tenantId, accountId: account.id, pipelineId: pipeline.id, stageId: stage.id,
      createdAt: new Date(scored.getTime() - 3600_000), actualCloseDate, aiWinProbability: 0.75,
      status: 'WON' as const, aiScoredAt: index === 1 ? actualCloseDate : scored, isWorkspaceSample: index === 4,
      aiInsights: { probability: index === 2 ? 0.15 : 0.75, modelVersion: 2, lowData: false },
    })) });
    const measured = await review('reviewer');
    expect(measured.statusCode).toBe(200);
    expect(measured.json().data).toMatchObject({ reviewed: 3, excluded: { timing: 1, evidence: 1 },
      cohorts: [{ modelVersion: 2, sample: 1, wins: 1, predicted: 0.75, observed: 1, brier: 0.0625 }] });
    expect(measured.json().data.cohorts[0].drift).toEqual({
      status: 'insufficient', previousSample: 0, recentSample: 1,
    });
    expect(measured.body).not.toContain('Private outcome');
    expect(measured.body).not.toContain(ownerId);
    await db.fieldPermission.create({ data: {
      tenantId, module: 'deal', field: 'aiInsights', roleName: 'SALES_REP', canRead: false,
    } });
    expect((await review('reviewer')).statusCode).toBe(403);
    expect((await review('outsider')).json().data).toMatchObject({ reviewed: 0, cohorts: [] });

  } finally {
    await app.close();
    try {
      await db.fieldPermission.deleteMany({ where });
      await db.aiModel.deleteMany({ where });
      await db.lead.deleteMany({ where });
      await db.deal.deleteMany({ where });
      await db.stage.deleteMany({ where });
      await db.pipeline.deleteMany({ where });
      await db.account.deleteMany({ where });
    } finally {
      await db.$disconnect();
    }
  }
}, 30_000);
