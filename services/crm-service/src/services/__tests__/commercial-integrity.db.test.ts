import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { assignLeadToTerritory } from '../../lib/territory-router.js';
import { createActivitiesService } from '../activities.service.js';
import { createDedupService } from '../dedup.service.js';
import { createAccountsService } from '../accounts.service.js';

const url = process.env.NEXUS_TEST_CRM_DATABASE_URL ?? process.env.QA_CRM_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
    !/^\/(qa_[a-z0-9_]+|nexus_suite_crm_service|nexus_crm|nexus_verify_crm)$/.test(target.pathname)) {
    throw Error('Expected isolated local CRM database');
  }
}

it.skipIf(!url)('reserves one final slot across two concurrent leads and records the fallback and deadline', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const ownerId = randomUUID();
  vi.stubEnv('CRM_FIRST_TOUCH_MINUTES', '30');
  try {
    for (const [i, name] of ['Unavailable', 'Full', 'West', 'Central'].entries()) {
      const territory = await db.territory.create({ data: {
        tenantId, name, assignmentMode: 'auto', createdAt: new Date(1000000 + i * 1000),
      } });
      const user = await db.user.create({ data: {
        tenantId, email: name + '@example.invalid', firstName: name, lastName: 'Test', isActive: i !== 0,
      } });
      await db.salesRep.create({ data: {
        tenantId, territoryId: territory.id, userId: user.id, capacity: 1, activeLeads: i === 1 ? 1 : 0,
      } });
    }
    const leads = await Promise.all(['A', 'B'].map(firstName => db.lead.create({
      data: { tenantId, firstName, lastName: 'Test', ownerId },
    })));
    const assignments = await Promise.all(leads.map(lead => assignLeadToTerritory(db as never, tenantId, lead)));
    expect(assignments.every(Boolean)).toBe(true);
    expect(new Set(assignments.map(a => a?.userId)).size).toBe(2);
    const decisions = await db.leadRoutingEvent.findMany({ where: { tenantId } });
    expect(decisions).toHaveLength(2);
    expect(decisions.every(d => d.reason.includes('Unavailable, Full'))).toBe(true);
    expect(decisions.find(d => d.reason.includes('by West'))?.alternativeRoutes).toMatchObject({
      nextMatch: 'Central', dueAt: expect.any(String),
    });
    expect(await db.salesRep.count({ where: { tenantId, activeLeads: { gt: 1 } } })).toBe(0);
  } finally {
    vi.unstubAllEnvs();
    for (const table of [db.leadRoutingEvent, db.lead, db.salesRep, db.territory, db.user]) {
      await (table as unknown as typeof db.activity).deleteMany({ where: { tenantId } });
    }
    await db.$disconnect();
  }
}, 30000);

it.skipIf(!url)('preserves opt-outs and the survivor on retry and ranks the next visible task across 100 deals', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID(), ownerId = randomUUID();
  try {
    const account = await db.account.create({ data: { tenantId, ownerId, name: 'West' } });
    const accountId = account.id;
    const accounts = createAccountsService(db as never, { publish: vi.fn().mockResolvedValue(null) } as never);
    await expect(accounts.updateAccount(tenantId, accountId, { name: 'Stale' } as never,
      ownerId, undefined, [], '"2001-01-01T00:00:00.000Z"')).rejects.toThrow(/changed/);
    const [master, duplicate] = await Promise.all([false, true].map(doNotCall => db.contact.create({
      data: { tenantId, accountId, ownerId: doNotCall ? randomUUID() : ownerId, firstName: 'Sam', lastName: 'A', doNotCall },
    })));
    await db.consentRecord.create({ data: { tenantId, contactId: duplicate.id, channel: 'EMAIL', status: 'WITHDRAWN' } });
    await db.activity.create({ data: { tenantId, ownerId, contactId: duplicate.id, type: 'CALL', subject: 'Reschedule' } });
    const svc = createDedupService(db as never);
    const merge = () => svc.mergeContactsByIds(tenantId, master.id, [duplicate.id], {}, ownerId);
    const results = await Promise.all([merge(), merge()]);
    expect(results.map(r => r.merged).sort()).toEqual([0, 1]);
    expect(results.every(r => r.masterId === master.id)).toBe(true);
    expect(await db.contact.findFirst({ where: { tenantId, id: master.id } })).toMatchObject({ ownerId, doNotCall: true });
    expect(await db.consentRecord.findFirst({ where: { tenantId, contactId: master.id } })).toMatchObject({
      status: 'WITHDRAWN', recordedBy: ownerId, withdrawnAt: expect.any(Date),
    });
    expect(await db.activity.count({ where: { tenantId, contactId: master.id } })).toBe(1);
    const pipeline = await db.pipeline.create({ data: { tenantId, name: 'Test' } });
    const pipelineId = pipeline.id;
    const stage = await db.stage.create({ data: { tenantId, pipelineId, name: 'Start', order: 1 } });
    const dealIds = Array.from({ length: 100 }, () => randomUUID());
    await db.deal.createMany({ data: dealIds.map(id => ({ id, name: id, tenantId, ownerId, accountId, stageId: stage.id, pipelineId })) });
    await db.activity.createMany({ data: Array.from({ length: 219 }, (_, i) => ({
      tenantId, ownerId, dealId: dealIds[Math.max(0, i - 119)], type: 'TASK' as const,
      subject: 'Step ' + i, dueDate: new Date(100000 + i * 1000),
    })) });
    const activities = createActivitiesService(db as never, {} as never);
    const durations: number[] = [];
    for (let n = 0; n < 20; n++) {
      const start = performance.now();
      const result = await activities.listActivities(tenantId, { dealIds, nextPerDeal: '1' },
        { page: 1, limit: 100, sortDir: 'asc' }, async rows => rows.filter(r => r.subject !== 'Step 0'));
      durations.push(performance.now() - start);
      expect(result.total).toBe(100);
      expect(result.data[0].subject).toBe('Step 1');
      expect(new Set(result.data.map(r => r.dealId)).size).toBe(100);
    }
    console.info('100-deal activity summary, local service p95 ms', Math.ceil(durations.sort((a, b) => a - b)[18]));
  } finally {
    for (const table of [db.outboxMessage, db.idempotencyKey, db.activity, db.fieldChangeLog, db.consentRecord,
      db.contact, db.deal, db.stage, db.pipeline, db.account]) {
      await (table as unknown as typeof db.activity).deleteMany({ where: { tenantId } });
    }
    await db.$disconnect();
  }
}, 30000);
