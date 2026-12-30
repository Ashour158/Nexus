import { computeBlindIndex } from '@nexus/security';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { assignLeadToTerritory } from '../../lib/territory-router.js';
import { createLeadsService } from '../leads.service.js';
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
      const rep = await db.salesRep.create({ data: {
        tenantId, territoryId: territory.id, userId: user.id, capacity: 1, activeLeads: i === 1 ? 1 : 0,
      } });
      if (i === 1) await db.lead.create({
        data: { tenantId, ownerId: user.id, firstName: 'Active', lastName: 'Test', assignedTo: rep.id, territoryId: territory.id },
      });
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
  const tenantId = randomUUID(), otherTenant = randomUUID(), ownerId = randomUUID();
  try {
    const account = await db.account.create({ data: { tenantId, ownerId, name: 'West' } });
    const accountId = account.id;
    const accounts = createAccountsService(db as never, { publish: vi.fn().mockResolvedValue(null) } as never);
    await expect(accounts.updateAccount(tenantId, accountId, { name: 'Stale' } as never,
      ownerId, undefined, [], '"2001-01-01T00:00:00.000Z"')).rejects.toThrow(/changed/);
    const email = 'sam@example.test';
    const emailHash = computeBlindIndex(email);
    const [master, duplicate] = await Promise.all([false, true].map(doNotCall => db.contact.create({
      data: { tenantId, accountId, ownerId: doNotCall ? randomUUID() : ownerId, firstName: 'Sam', lastName: 'A', doNotCall,
        ...(doNotCall && { email, emailHash }) },
    })));
    await db.consentRecord.create({ data: { tenantId, contactId: duplicate.id, channel: 'EMAIL', status: 'WITHDRAWN' } });
    await db.activity.create({ data: { tenantId, ownerId, contactId: duplicate.id, type: 'CALL', subject: 'Reschedule' } });
    // A legacy child may hold a globally valid contact ID owned by another
    // tenant. Even an unscoped test client must leave that tenant's rows alone.
    const foreign = { tenantId: otherTenant, contactId: duplicate.id };
    await db.activity.create({ data: { ...foreign, ownerId, type: 'CALL', subject: 'Separate' } });
    for (const child of [foreign, { ...foreign, tenantId }]) {
      await db.note.create({ data: { ...child, authorId: ownerId, content: 'Test note' } });
      await db.emailThread.create({ data: { ...child, subject: 'Test', externalId: randomUUID(), provider: 'test' } });
    }
    const svc = createDedupService(db as never);
    const merge = () => svc.mergeContactsByIds(tenantId, master.id, [duplicate.id], {}, ownerId);
    const results = await Promise.all([merge(), merge()]);
    expect(results.map(r => r.merged).sort()).toEqual([0, 1]);
    expect(results.every(r => r.masterId === master.id)).toBe(true);
    expect(await db.contact.findFirst({ where: { tenantId, id: master.id } })).toMatchObject({ ownerId, doNotCall: true, email, emailHash });
    expect(await db.contact.findFirst({ where: { tenantId, id: duplicate.id } })).toMatchObject({
      isActive: false, deletedAt: expect.any(Date), emailHash: null,
    });
    expect(await db.consentRecord.findFirst({ where: { tenantId, contactId: master.id } })).toMatchObject({
      status: 'WITHDRAWN', recordedBy: ownerId, withdrawnAt: expect.any(Date),
    });
    expect(await db.activity.count({ where: { tenantId, contactId: master.id } })).toBe(1);
    expect(await db.activity.count({ where: foreign })).toBe(1);
    expect(await db.note.count({ where: foreign })).toBe(1);
    expect(await db.emailThread.count({ where: foreign })).toBe(1);
    expect(await db.note.count({ where: { tenantId, contactId: master.id } })).toBe(1);
    expect(await db.emailThread.count({ where: { tenantId, contactId: master.id } })).toBe(1);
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
    await db.activity.deleteMany({ where: { tenantId: otherTenant } });
    await db.note.deleteMany({ where: { tenantId: { in: [tenantId, otherTenant] } } });
    await db.emailThread.deleteMany({ where: { tenantId: { in: [tenantId, otherTenant] } } });
    for (const table of [db.outboxMessage, db.idempotencyKey, db.activity, db.fieldChangeLog, db.consentRecord,
      db.contact, db.deal, db.stage, db.pipeline, db.account]) {
      await (table as unknown as typeof db.activity).deleteMany({ where: { tenantId } });
    }
    await db.$disconnect();
  }
}, 30000);

it.skipIf(!url)('releases one assignment across conversion retries, reassignment, archive, restore and qualification', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID(), ownerId = randomUUID();
  const service = createLeadsService(db as never, { publish: vi.fn().mockResolvedValue(undefined) } as never);
  try {
    const route = await db.territory.create({ data: { tenantId, name: 'North', countries: ['EG'], assignmentMode: 'auto' } });
    const reps = await Promise.all(['One', 'Two'].map(async (name,i) => {
      const user = await db.user.create({ data: { tenantId, email: name + '@example.test', firstName: name, lastName: 'Test' } });
      return db.salesRep.create({ data: {
        tenantId, userId: user.id, territoryId: i === 0 ? route.id : null, capacity: 1, activeLeads: i === 0 ? 1 : 0,
      } });
    }));
    const check = async (one: number, two: number) => {
      const rows = await Promise.all(reps.map(r => db.salesRep.findFirstOrThrow({ where: { tenantId, id: r.id } })));
      expect(rows.map(r => r.activeLeads)).toEqual([one, two]);
    };
    const capture = (name: string, mode: 'auto' | 'manual' = 'auto') => service.createLead(tenantId, {
      firstName: name, lastName: 'Buyer', gdprConsent: true, country: 'EG', company: name,
      assignmentMode: mode, ownerId: mode === 'auto' ? ownerId : reps[1].userId,
      tags: [], customFields: {}, source: 'MANUAL', rating: 'COLD',
    }, true);
    const first = await capture('First');
    expect(first.assignedTo).toBe(reps[0].id); // Repairs stale capacity before considering a slot.
    await check(1, 0);
    const unmatched = await capture('Overflow');
    expect(unmatched.needsAssignment).toBe(true);
    expect(unmatched.ownerId).toBe(ownerId);
    const convert = () => service.convertLead(tenantId, first.id, { createDeal: false });
    const [a, b] = await Promise.all([convert(), convert()]);
    expect(a.contact.id).toBe(b.contact.id);
    await check(0, 0);
    const second = await capture('Second');
    expect(second.ownerId).toBe(reps[0].userId);
    await convert();
    await check(1, 0);
    await service.updateLead(tenantId, second.id, { ownerId: reps[1].userId });
    await check(0, 1);
    await service.deleteLead(tenantId, second.id);
    await check(0, 0);
    const archived = await service.archivedLeads({ tenantId, deletedAt: { not: null } }, { roles: ['ADMIN'] }, 1, 100);
    expect(archived).toMatchObject({ total: 1, data: [{ id: second.id }] });
    await expect(service.restoreLead(randomUUID(), second.id)).rejects.toThrow();
    await expect(service.restoreLead(tenantId, second.id, reps[0].userId)).rejects.toThrow();
    const recovered = await service.restoreLead(tenantId, second.id, reps[1].userId);
    expect(recovered).toMatchObject({ ownerId: reps[1].userId, deletedAt: null });
    await check(0, 1);
    await service.updateLead(tenantId, second.id, { status: 'UNQUALIFIED' });
    await check(0, 0);
    const explicit = await capture('Manual', 'manual');
    expect(explicit.assignedTo).toBe(reps[1].id);
    await check(0, 1);

    const members = [randomUUID(), randomUUID()];
    const rotation = await db.assignmentRule.create({ data: {
      tenantId, module: 'lead', name: 'Auto', strategy: 'ROUND_ROBIN', assigneePool: members,
    } });
    await db.validationRule.create({data: {
      tenantId, objectType: 'lead', name: 'Qualify', condition: {field:'status',operator:'eq',value:'NEW'},
      requirement: { requiredFields: ['industry'] }, errorMessage: 'Industry required',
    }});
    const register = (index: number, valid = true) => service.createLead(tenantId, {
      firstName: 'Buyer', lastName: String(index), ownerId, assignmentMode: 'auto',
      directory: new Set(members), tags: [], customFields: {}, source: 'MANUAL', rating: 'COLD',
      ...(valid ? {industry:'Healthcare'} : {}),
    }, true);
    await expect(register(0, false)).rejects.toThrow();
    const rotated = await Promise.all(Array.from({length:6}, (_,index) => register(index)));
    expect(members.map(id => rotated.filter(row => row.ownerId === id).length)).toEqual([3,3]);
    expect((await db.assignmentRule.findUniqueOrThrow({ where: { id: rotation.id } })).cursor).toBe(6);
  } finally {
    for (const table of [db.assignmentRule, db.validationRule, db.leadRoutingEvent, db.lead, db.salesRep, db.territory, db.user, db.fieldChangeLog,
      db.contact, db.account, db.idempotencyKey]) {
      await (table as unknown as typeof db.activity).deleteMany({ where: { tenantId } });
    }
    await db.$disconnect();
  }
}, 30000);

it.skipIf(!url)('counts and pages the same readable lead set through encrypted-field scans, queues and first touches', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID(), ownerId = randomUUID();
  const service = createLeadsService(db as never, {} as never);
  try {
    const prospect = await db.lead.create({ data: {
      tenantId, ownerId, firstName: 'Noura', lastName: 'Farouk', email: 'qa-email@example.test', company: 'Jasmine',
      createdAt: new Date(0), status: 'QUALIFIED', score: 92, firstTouchDueAt: new Date(100), needsAssignment: true,
    } });
    await db.lead.createMany({ data: Array.from({ length: 5001 }, (_,i) => ({
      tenantId, ownerId, firstName: 'Local', lastName: String(i), createdAt: new Date(1000),
    })) });
    await db.lead.create({ data: { tenantId, ownerId: randomUUID(), firstName: 'Noura', lastName: 'Farouk', company: 'Jasmine' } });
    const list = (filters: Parameters<typeof service.listLeads>[1], page = 1, roles: string[] = []) =>
      service.listLeads(tenantId, filters, { page, limit: 75, sortDir: 'desc' }, { roles },
        { tenantId, sub: ownerId, roles, permissions: ['activities:read'] } as never, new Set([ownerId]));
    for (const search of ['Noura Farouk', 'jasmine', 'QA-EMAIL']) {
      const result = await list({ search });
      expect(result.data.map(row => row.id)).toEqual([prospect.id]);
      expect(result.summary).toMatchObject({ counts: { QUALIFIED: 1 }, averageScore: 92 });
    }
    const final = await list({}, 67, ['ADMIN']);
    expect(final.total).toBe(5003);
    expect(final.data.at(-1)?.id).toBe(prospect.id);
    expect(final.summary.counts.QUALIFIED).toBe(1);
    expect((await list({ queue: 'unassigned' })).total).toBe(1);
    expect((await list({ queue: 'overdue' })).total).toBe(1);
    const activity = { tenantId, ownerId, leadId: prospect.id, status: 'COMPLETED' as const };
    await db.activity.createMany({ data: [
      { ...activity, type: 'LUNCH', subject: 'Lunch', completedAt: new Date(10) },
      { ...activity, type: 'CONFERENCE', subject: 'Summit', completedAt: new Date(30) },
    ] });
    expect((await list({ queue: 'overdue' })).total).toBe(1);
    await db.activity.create({ data: { ...activity, type: 'CALL', subject: 'Intro', outcome: 'VOICEMAIL', completedAt: new Date(120) } });
    expect((await list({ queue: 'overdue' })).total).toBe(0);
    const stats = async () => (await list({ search: 'Jasmine', sla: true })).summary.sla;
    expect(await stats()).toMatchObject({ contacted: 1, responded: 0, late: 1, overdue: 0, noDeadline: 0 });
    const touch = async () => (await list({ search: 'Jasmine' })).data[0];
    expect(await touch()).toMatchObject({ firstTouchComplete: true, firstTouchAt: new Date(120), firstTouchLate: true });
    await db.activity.create({ data: { ...activity, type: 'EMAIL', subject: 'Earlier outreach', completedAt: new Date(100) } });
    expect(await touch()).toMatchObject({ firstTouchAt: new Date(100), firstTouchLate: false });
    await db.activity.create({ data: { ...activity, type: 'CALL', subject: 'Reached customer', outcome: 'CONNECTED', completedAt: new Date(150) } });
    expect(await stats()).toMatchObject({ contacted: 1, responded: 1, onTime: 1, late: 0 });
    expect(await touch()).toMatchObject({ responseRecorded: true, firstResponseAt: new Date(150) });
    // Migrations stamp completed activities automatically. A schema-only fixture
    // also exercises legacy rows without that clock.
    const recorded = await db.activity.create({ data: { ...activity, type: 'CALL', subject: 'Logged call' } });
    const earliest = recorded.completedAt === null ? null : new Date(100);
    expect(await touch()).toMatchObject({
      firstTouchComplete: true, firstTouchAt: earliest, firstTouchLate: earliest === null ? null : false,
    });
  } finally {
    await db.activity.deleteMany({ where: { tenantId } });
    await db.lead.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 60000);
