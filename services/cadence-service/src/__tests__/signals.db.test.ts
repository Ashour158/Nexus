import { createCadencesService } from '../services/cadences.service.js';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import Fastify from 'fastify';
import { PrismaClient } from '../../../../node_modules/.prisma/cadence-client/index.js';
import { bindMailboxMessage, exitOnBooking, exitOnReply, queuedEmailResult } from '../services/signals.js';
import { createRepStepsService } from '../services/rep-steps.service.js';
import { registerRepStepsRoutes } from '../routes/rep-steps.routes.js';

const url = process.env.NEXUS_TEST_CADENCE_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    || !/^\/(?:qa_[a-z0-9_]+|nexus_suite_cadence_service|nexus_cadence)$/.test(target.pathname)) {
    throw new Error('Expected a local cadence test database');
  }
}

it.skipIf(!url)('finds, resumes and archives paused cadences without sending anything', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const service = createCadencesService(db);
  try {
    const { id } = await service.createCadence(tenantId, { name: 'Waiting', objectType: 'CONTACT',
      steps: [{ position: 0, type: 'WAIT' }], isActive: false });
    expect(await service.listCadences(tenantId)).toMatchObject([{ id, isActive: false, archivedAt: null }]);
    expect(await service.listCadences(randomUUID())).toEqual([]);
    await service.updateCadence(tenantId, id, { isActive: true });
    expect(await service.listCadences(tenantId)).toMatchObject([{ id, isActive: true }]);
    expect(await service.getAnalytics(tenantId, id)).toMatchObject({
      totalEnrollments: 0, perStep: [{ type: 'WAIT', emailExecutions: 0 }],
    });
    await service.deleteCadence(tenantId, id);
    expect(await service.listCadences(tenantId)).toMatchObject([{ isActive: false, archivedAt: expect.any(Date) }]);
  } finally {
    await db.cadenceTemplate.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
});

it.skipIf(!url)('counts large cohorts, repeated executions and variants without double-counting reach', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID(), cadenceId = randomUUID();
  try {
    await db.cadenceTemplate.create({ data: { id: cadenceId, tenantId, name: 'Large cohort',
      steps: { create: { position: 0, type: 'EMAIL', variantB: { subject: 'B' } } } } });
    const ids = Array.from({ length: 5001 }, (_, i) => tenantId + '-' + i);
    await db.cadenceEnrollment.createMany({ data: ids.map((id, i) => ({
      id, tenantId, cadenceId, ownerId: 'rep', objectId: id, objectType: 'LEAD' as const,
      status: i === 0 ? 'EXITED' as const : 'ACTIVE' as const,
    })) });
    const schedule = { stepPosition: 0, stepType: 'EMAIL' as const, scheduledAt: new Date() };
    await db.stepExecution.createMany({ data: ids.map(enrollmentId => ({
      ...schedule, enrollmentId, status: 'EXECUTED' as const,
    })) });
    await db.stepExecution.createMany({ data: Array.from({ length: 1001 }, () => ({
      ...schedule, enrollmentId: ids[0], status: 'FAILED' as const, variant: 'B',
    })) });
    const service = createCadencesService(db);
    expect(await service.getAnalytics(randomUUID(), cadenceId)).toBeNull();
    expect(await service.getAnalytics(tenantId, cadenceId)).toMatchObject({
      totalEnrollments: 5001, email: { reported: 5001, failed: 1001, delivered: 0 },
      perStep: [{ reached: 5001, completionRate: 1, exitRate: 1 / 5001,
        abTest: { enabled: true, variantA: { executed: 5001 }, variantB: { failed: 1001 } } }],
    });
  } finally {
    await db.cadenceEnrollment.deleteMany({ where: { tenantId } });
    await db.cadenceTemplate.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 60000);

it.skipIf(!url)('scopes booking, reply, rep queue and restart by tenant, type, run and execution', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const owner = { tenantId, ownerId: 'rep' };
  const app = Fastify();
  const rep = createRepStepsService(db);
  app.addHook('preHandler', async req => {
    Object.assign(req, { user: { tenantId, sub: owner.ownerId, permissions: ['*'] } });
  });
  await registerRepStepsRoutes(app, rep);
  try {
    const template = (objectType: 'CONTACT' | 'LEAD', exitOnMeeting: boolean, exitOnReply = true) =>
      db.cadenceTemplate.create({ data: { tenantId, objectType, name: randomUUID(), exitOnMeeting, exitOnReply,
        steps: { create: [{ position: 0, type: 'EMAIL' }] } } });
    const [a, b, c, d] = await Promise.all([template('LEAD', true), template('LEAD', false),
      template('LEAD', true, false), template('CONTACT', true)]);
    const objectId = a.id;
    const enroll = async (cadence: typeof a, restartFrom?: string) => {
      const response = await app.inject({ method: 'POST', url: '/api/v1/rep-steps/enroll',
        payload: { objectId, cadenceId: cadence.id, objectType: cadence.objectType, restartFrom } });
      expect(response.statusCode).toBe(201);
      return response.json().data;
    };
    const [first, second, third, fourth] = await Promise.all([a,b,c,d].map(row => enroll(row)));
    expect((await enroll(a)).outcome).toBe('already');
    const sender = 'buyer@example.test';
    const email = (enrollmentId: string) => db.stepExecution.create({ data: {
      enrollmentId, stepPosition: 1, stepType: 'EMAIL', scheduledAt: new Date(), status: 'EXECUTED',
      result: queuedEmailResult(sender),
    } });
    const [linked, disabled] = await Promise.all([email(first.id), email(third.id)]);
    const occurredAt = new Date().toISOString();
    const reply = { leadId: objectId, sender, occurredAt, isReply: true, automatic: false, direction: 'INBOUND',
      cadenceExecutionId: linked.id };
    for (const change of [{ isReply: false }, { automatic: true }, { sender: 'other@example.test' },
      { cadenceExecutionId: disabled.id }, { cadenceExecutionId: undefined }, { leadId: 'other' }]) {
      expect(await exitOnReply(db, tenantId, { ...reply, ...change })).toBe(0);
    }
    expect(await exitOnReply(db, 'other', reply)).toBe(0);
    expect(await exitOnReply(db, tenantId, reply)).toBe(1);
    expect(await exitOnReply(db, tenantId, reply)).toBe(0);
    const booking = { type: 'MEETING', activityId: 'activity', leadId: objectId, occurredAt, startDate: occurredAt, status: 'PLANNED' };
    for (const status of ['COMPLETED', 'CANCELLED']) expect(await exitOnBooking(db, tenantId, { ...booking, status })).toBe(0);
    expect(await exitOnBooking(db, tenantId, booking)).toBe(1);
    expect(await exitOnBooking(db, tenantId, booking)).toBe(0);
    const active = await db.cadenceEnrollment.findMany({ where: { tenantId, status: 'ACTIVE' } });
    expect(active.map(e => e.id).sort()).toEqual([second.id, fourth.id].sort());
    const staleStep = await db.stepExecution.findFirstOrThrow({ where: { enrollmentId: first.id, status: 'AWAITING_REP' } });
    const restart = await enroll(a);
    expect(restart.outcome).toBe('restart');
    const race = await Promise.all([enroll(a, restart.restartFrom), enroll(a, restart.restartFrom)]);
    expect(race.map(row => row.outcome).sort()).toEqual(['already', 'restarted']);
    expect(await exitOnReply(db, tenantId, reply)).toBe(0);
    expect(await rep.dispose(owner, staleStep.id, 'Sent')).toBe(false);
    expect((await rep.enroll({ ...owner, ownerId: 'different rep' }, {
      objectType: 'LEAD', objectId, cadenceId: a.id, startStep: 1,
    }))?.outcome).toBe('blocked');
    const due = await rep.list(owner);
    const step = due.find(row => row.sequence === a.name)!;
    expect(await rep.dispose(owner, step.id, 'Connected')).toBe(false);
    const devices = await Promise.all([rep.dispose(owner, step.id, 'Sent'), rep.dispose(owner, step.id, 'Sent')]);
    expect(devices.sort()).toEqual([false, true]);
    expect((await enroll(a)).outcome).toBe('restart');
    await db.stepExecution.createMany({ data: Array.from({ length: 99 }, () => ({
      enrollmentId: second.id, stepType: 'EMAIL' as const, status: 'AWAITING_REP' as const,
      scheduledAt: new Date(0), stepPosition: 0,
    })) });
    const page = async (n: number) => (await app.inject({ method: 'GET', url: '/api/v1/rep-steps?page=' + n })).json().data;
    const one = await page(1), two = await page(2);
    expect(one).toHaveLength(100);
    expect(two).toHaveLength(1);
    expect(new Set([...one, ...two].map(row => row.id)).size).toBe(101);
    const anchor = one[99];
    await db.stepExecution.update({ where: { id: one[0].id }, data: { status: 'SKIPPED' } });
    const cursor = new URLSearchParams({ afterAt: anchor.scheduledAt, afterId: anchor.id });
    const next = await app.inject({ method: 'GET', url: '/api/v1/rep-steps?' + cursor });
    expect(next.json().data.map((row: { id: string }) => row.id)).toEqual([two[0].id]);
    const outbound = { cadenceExecutionId: due.find(row => row.sequence === d.name)!.id, ownerId: owner.ownerId,
      contactId: objectId, direction: 'OUTBOUND', rfcMessageId: 'provider@example.test', to: sender, occurredAt };
    await bindMailboxMessage(db, tenantId, outbound);
    expect(await exitOnReply(db, tenantId, { ...reply, leadId: null, contactId: objectId, cadenceExecutionId: undefined,
      parentMessageId: outbound.rfcMessageId })).toBe(1);
  } finally {
    await app.close();
    await db.cadenceEnrollment.deleteMany({ where: { tenantId } });
    await db.cadenceTemplate.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);

it.skipIf(!url)('100 contact journeys converge across replay, foreign identities, disabled exits and late events', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  try {
    const templates = await Promise.all([true, false].map(enabled => db.cadenceTemplate.create({
      data: { tenantId, name: String(enabled), objectType: 'CONTACT', exitOnReply: enabled, exitOnMeeting: enabled },
    })));
    const occurredAt = '2026-01-02T12:00:00.000Z';
    const stale = '2025-12-31T12:00:00.000Z';
    const expected: (string | null)[] = [];
    for (let i = 0; i < 100; i++) {
      const scenario = i % 10;
      const contactId = 'contact-' + String(i).padStart(2, '0');
      const sender = 'contact' + i + '@example.test';
      const enrollment = await db.cadenceEnrollment.create({ data: {
        tenantId, cadenceId: templates[scenario === 9 ? 1 : 0]!.id,
        objectId: contactId, objectType: 'CONTACT', ownerId: 'rep', enrolledAt: new Date('2026-01-01'),
        executions: { create: { stepPosition: 1, stepType: 'EMAIL', scheduledAt: new Date('2026-01-01'),
          createdAt: new Date('2026-01-01'), status: 'EXECUTED', result: queuedEmailResult(sender) } },
      }, include: { executions: true } });
      const booking = { contactId, occurredAt, type: 'MEETING', activityId: 'booking-' + i, status: 'PLANNED', startDate: occurredAt };
      const reply = { contactId, sender, occurredAt, direction: 'INBOUND', automatic: false, isReply: true,
        cadenceExecutionId: enrollment.executions[0]!.id };
      const book = (change = {}) => exitOnBooking(db, tenantId, { ...booking, ...change });
      const respond = (change = {}) => exitOnReply(db, tenantId, { ...reply, ...change });
      const replay = async (f: () => Promise<number>) => {
        const result = await Promise.all([f(), f()]);
        expect(result.sort()).toEqual([0, 1]);
      };
      expect(await respond({ occurredAt: stale })).toBe(0);
      expect(await book({ occurredAt: stale })).toBe(0);
      if (scenario === 0 || scenario === 1) {
        await replay(respond);
        expect(await book()).toBe(0);
        expected.push('replied');
      } else if (scenario === 2 || scenario === 3) {
        await replay(book);
        expect(await respond()).toBe(0);
        expected.push('meeting_booked');
      } else {
        if (scenario === 4) await respond({ sender: 'wrong@example.test' });
        if (scenario === 5) await respond({ automatic: true });
        if (scenario === 6) await respond({ contactId: 'foreign' });
        if (scenario === 7) await exitOnReply(db, 'other-tenant', reply);
        if (scenario === 8) await book({ status: 'CANCELLED' });
        if (scenario === 9) { await respond(); await book(); }
        expected.push(null);
      }
    }
    const rows = await db.cadenceEnrollment.findMany({ where: { tenantId }, orderBy: { objectId: 'asc' } });
    expect(rows.map(row => row.exitReason)).toEqual(expected);
    expect(rows.filter(row => row.status === 'ACTIVE')).toHaveLength(60);
  } finally {
    await db.cadenceEnrollment.deleteMany({ where: { tenantId } });
    await db.cadenceTemplate.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 60000);
