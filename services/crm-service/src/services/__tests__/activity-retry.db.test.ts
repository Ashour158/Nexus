import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { registerTasksRoutes } from '../../routes/tasks.routes.js';
import { registerMeetingsRoutes } from '../../routes/meetings.routes.js';
import { registerActivitiesRoutes } from '../../routes/activities.routes.js';
import { createActivitiesService } from '../activities.service.js';

vi.mock('../../lib/access-context.js', () => ({ resolveSubordinateIds: async () => new Set<string>() }));

const url = process.env.NEXUS_TEST_CRM_DATABASE_URL ?? process.env.QA_CRM_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    || !/^\/(?:qa_[a-z0-9_]+|nexus_suite_crm_service|nexus_crm|nexus_verify_crm)$/.test(target.pathname)) {
    throw new Error('Expected a local crm test database');
  }
}

it.skipIf(!url)('recovers a lost call response and counts only readable records before pagination', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const app = Fastify();
  const tenantId = randomUUID();
  const ownerId = 'c000000000000000000000001';
  const producer = { publish: vi.fn().mockRejectedValue(new Error('offline')) };
  const service = createActivitiesService(db as never, producer as never);
  const grants = ['activities:create', 'activities:read:own'];
  let actor = ownerId;
  app.addHook('preHandler', async req => { Object.assign(req, {
    user: { tenantId, sub: actor, permissions: grants, roles: actor !== ownerId ? ['ADMIN'] : [] },
  }); });
  await registerActivitiesRoutes(app, db as never, producer as never);
  await registerTasksRoutes(app, db as never, producer as never);
  await registerMeetingsRoutes(app, db as never, producer as never);
  const path = '/api/v1/activities';
  try {
    const lead = await db.lead.create({ data: { tenantId, ownerId, firstName: 'L', lastName: 'A', company: 'QA', tags: [] } });
    const payload = { requestId: randomUUID(), direction: 'OUTBOUND', leadId: lead.id, outcome: 'CONNECTED', durationSeconds: 45 };
    const submit = () => app.inject({ method: 'POST', url: path + '/call', payload });
    const [first, retry] = await Promise.all([submit(), submit()]);
    expect(first.statusCode, first.body).toBe(201);
    expect(retry.statusCode, retry.body).toBe(201);
    const id = first.json().data.id;
    expect(retry.json().data).toMatchObject({ id, customFields: { durationSeconds: 45, outcome: 'CONNECTED' } });
    const follow = { requestId: payload.requestId, subject: 'Tomorrow', dueDate: new Date(Date.now() + 86_400_000).toISOString() };
    await Promise.all([1, 2].map(() => service.completeActivity(tenantId, id, payload.outcome, follow)));
    expect(await db.activity.count({ where: { tenantId } })).toBe(2);
    expect(await db.activity.findFirst({ where: { tenantId, type: 'TASK' } })).toMatchObject({ dueDate: new Date(follow.dueDate) });
    expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'activity.created' } })).toBe(2);
    expect(await db.outboxMessage.findFirst({ where: { tenantId, eventType: 'activity.completed' } }))
      .toMatchObject({ payload: { leadId: lead.id, activityId: id, outcome: payload.outcome } });
    expect(producer.publish).not.toHaveBeenCalled();

    const source = await db.activity.findFirstOrThrow({ where: { tenantId, type: 'TASK' } });
    const previous = '"' + source.updatedAt.toISOString() + '"';
    const later = new Date(Date.now() + 86_400_000 * 2).toISOString();
    const shift = () => service.rescheduleActivity(tenantId, source.id, later, previous);
    const moved = await shift();
    expect(moved.dueDate?.toISOString()).toBe(later);
    expect((await shift()).updatedAt).toEqual(moved.updatedAt);
    await expect(service.rescheduleActivity(tenantId, source.id, follow.dueDate, previous))
      .rejects.toMatchObject({code:'STALE_ACTIVITY'});
    const callback = { ...follow, requestId: randomUUID(), subject: 'Call buyer', timeZone: 'Asia/Riyadh' };
    const finish = () => service.completeActivity(tenantId, source.id, 'CALLBACK_REQUESTED', callback);
    await Promise.all([finish(), finish()]);
    expect(await db.activity.findFirstOrThrow({ where: { tenantId, id: source.id } })).toMatchObject({
      status: 'COMPLETED', outcome: 'CALLBACK_REQUESTED', completedAt: expect.any(Date),
    });
    expect(await db.activity.findMany({ where: { tenantId, subject: callback.subject } })).toMatchObject([{
      ownerId, leadId: lead.id, type: 'TASK', customFields: { followUpOf: source.id, callbackZone: callback.timeZone },
    }]);
    await expect(shift()).rejects.toThrow('Cannot reschedule');
    await expect(service.completeActivity(tenantId, source.id, 'NO_ANSWER', callback))
      .rejects.toThrow('Check the existing follow-up');
    const pipeline = await db.pipeline.create({ data: { tenantId, name: 'Test', stages: { create: [
      { tenantId, name: 'First', order: 0, probability: 50 },
    ] } }, include: { stages: true } });
    const account = await db.account.create({ data: { tenantId, ownerId, name: 'QA', tags: [] } });
    const deal = await db.deal.create({ data: { tenantId, ownerId, accountId: account.id, name: 'Test', pipelineId: pipeline.id,
      stageId: pipeline.stages[0]!.id, amount: 12, tags: [] } });
    const dealId = deal.id;
    await db.activity.createMany({ data: Array.from({ length: 151 }, (_, n) => ({
      tenantId, dealId, ownerId: n % 2 === 0 ? ownerId : 'other', type: 'TASK' as const, subject: 'Check ' + n,
    })) });
    const list = (query: string) => app.inject({ method: 'GET', url: path + '?' + query });
    expect((await list('dealIds=' + dealId + '&dealId=' + dealId)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await list('dealIds=' + Array(101).fill(dealId).join(','))).statusCode).toBeGreaterThanOrEqual(400);
    const page = await list('dealIds=' + dealId + '&status=OPEN&overdue=false&priority=NORMAL&limit=75&page=2');
    expect(page.statusCode, page.body).toBe(200);
    expect(page.json().data).toMatchObject({ total: 76, data: [{ ownerId, dealId }] });
    const reps = [randomUUID(), randomUUID()];
    await db.user.createMany({ data: reps.map(id => ({
      id, tenantId, email: id + '@example.test', firstName: 'Noor', lastName: 'Ali',
    })) });
    expect((await list('ownerId=' + reps[0])).statusCode).toBe(403);
    const task = {
      ownerId, type: 'TASK', priority: 'HIGH', entityType: 'COACHING', entityId: reps[1],
      subject: 'Coaching with Noor Ali', description: 'Review dated steps', dueDate: '2027-02-24T12:00:00.000Z',
      customFields: { period: '2027-02', requestId: randomUUID() },
    };
    const coach = (payload: object) => app.inject({ method: 'POST', url: path, payload });
    expect((await coach(task)).statusCode).toBe(403);
    grants.push('reports:read:all', 'deals:read:all');
    expect((await coach({ ...task, ownerId: reps[0] })).statusCode).toBe(403);
    expect((await coach({ ...task, entityId: randomUUID() })).statusCode).toBe(403);
    const created = await coach(task);
    expect(created.statusCode, created.body).toBe(201);
    expect((await coach(task)).json().data.id).toBe(created.json().data.id);
    const tasks = await list('ownerId=' + ownerId + '&type=TASK&q=Coaching');
    expect(tasks.json().data).toMatchObject({ total: 1, data: [{ ownerId, entityId: reps[1], dueDate: task.dueDate,
      customFields: { repId: reps[1], period: task.customFields.period, managerId: ownerId } }] });
    const privateId = created.json().data.id;
    expect(await db.outboxMessage.count({ where: { tenantId, aggregateId: privateId } })).toBe(0);
    expect((await app.inject(path + '/' + privateId)).statusCode).toBe(200);
    await db.activity.update({ where: { id: privateId }, data: { dueDate: new Date() } });
    actor = reps[0]!;
    grants.push('*');
    // Even a tenant administrator and unrestricted activity reader is not the author.
    const hidden = await list('q=Coaching');
    expect(hidden.json().data).toMatchObject({ total: 0, data: [] });
    for (const endpoint of ['tasks', 'tasks/overdue', 'tasks/due-today', 'calendar']) {
      const rows = await app.inject('/api/v1/' + endpoint);
      expect(rows.statusCode, rows.body).toBe(200);
      expect(rows.body).not.toContain(privateId);
    }
    for (const endpoint of ['tasks', 'meetings', 'activities']) {
      const url = '/api/v1/' + endpoint + '/' + privateId;
      for (const method of ['GET', 'DELETE', 'PATCH'] as const) {
        const result = await app.inject({ method, url, ...(method === 'PATCH' && { payload: { subject: 'Unauthorized' } }) });
        expect([403,404], result.body).toContain(result.statusCode);
      }
    }
    expect(await db.activity.findFirst({ where: { id: privateId, tenantId } })).toMatchObject({ deletedAt: null, subject: task.subject });
    actor = ownerId;
    expect((await app.inject(path + '/' + privateId)).statusCode).toBe(200);
    const arrival = 'Reception';
    const createVisit = await app.inject({ method:'POST', url:path, payload: {
      ownerId, leadId: lead.id, subject: 'Pilot visit', type: 'MEETING', location: 'HQ',
      startDate: '2027-01-04T11:00:00.000Z', endDate: '2027-01-04T11:45:00.000Z',
      attendees: ['Rep@example.test', 'rep@example.test', 'buyer@example.test'], customFields: {siteVisit: true},
    } });
    expect(createVisit.statusCode, createVisit.body).toBe(201);
    const visitId = createVisit.json().data.id;
    expect(createVisit.json().data).toMatchObject({duration: 45, attendees: ['rep@example.test','buyer@example.test']});
    const visit = path + '/' + visitId;
    const arrivalResponse = await app.inject({ method:'PATCH', url:visit, payload: {
      status:'IN_PROGRESS', customFields:{visitArrival: arrival},
    } });
    expect(arrivalResponse.statusCode, arrivalResponse.body).toBe(200);
    const finishVisit = await app.inject({ method:'POST', url:visit + '/complete', payload:{
      outcome:'FULFILLED', departure:'Lobby', brief:'Proposal requested',
    } });
    expect(finishVisit.statusCode, finishVisit.body).toBe(200);
    const saved = await db.activity.findFirstOrThrow({ where: { tenantId, id: visitId } });
    expect(saved).toMatchObject({ status:'COMPLETED', customFields:{ visitStart:expect.any(String), visitEnd:expect.any(String),
      visitArrival:arrival, visitDeparture:'Lobby', completionBrief:'Proposal requested' } });
    const resultEvent = await db.outboxMessage.findFirstOrThrow({ where:{tenantId, aggregateId:visitId, eventType:'activity.completed'} });
    expect(resultEvent.payload).toMatchObject({ attendeeCount:2, duration:saved.duration, outcome:'FULFILLED' });
    expect(JSON.stringify(resultEvent.payload)).not.toContain('buyer@example.test');
  } finally {
    await app.close();
    for (const table of [db.outboxMessage, db.idempotencyKey, db.activity, db.deal, db.stage, db.account, db.pipeline, db.lead, db.user]) {
      await (table as typeof db.activity).deleteMany({ where: { tenantId } });
    }
    await db.$disconnect();
  }
}, 30000);
