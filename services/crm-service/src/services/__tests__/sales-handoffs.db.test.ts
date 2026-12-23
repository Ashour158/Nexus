import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { CreateActivitySchema, CreateLeadSchema } from '@nexus/validation';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { registerDealsRoutes } from '../../routes/deals.routes.js';
import { createDealsService } from '../deals.service.js';
import { createLeadsService } from '../leads.service.js';
import { createActivitiesService } from '../activities.service.js';

// Only external services are substituted. Exercise the actual approval route,
// transaction boundaries, ownership decisions, history and outbox on Postgres.
const team = vi.hoisted(() => new Set<string>());
vi.mock('../../lib/team-resolver.js', () => ({
  resolveTeamMemberIds: async (id: string) => [id, ...team],
}));
vi.mock('../../lib/blueprint-client.js', () => ({ assertValidStageTransition: vi.fn() }));
vi.mock('@nexus/cache', () => ({
  getSharedCache: () => ({ cacheAside: async (_key: string, load: () => Promise<unknown>) => load() }),
}));

const url = process.env.QA_CRM_DATABASE_URL;
function database() {
  const target = new URL(url!);
  if (!['postgresql:', 'postgres:'].includes(target.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
    !/^\/qa_[a-z0-9_]+$/.test(target.pathname) ||
    [...target.searchParams.keys()].some(key => !['schema', 'connection_limit'].includes(key))) {
    throw new Error('Expected an isolated local qa_ database');
  }
  return new PrismaClient({ datasources: { db: { url } } });
}

describe.skipIf(!url)('CRM handoffs on PostgreSQL', () => {
  it('assigns once per real owner change and links each notification to the intended lead or task', async () => {
    const db = database();
    const tenantId = randomUUID();
    const publisher = { publish: vi.fn().mockResolvedValue(undefined) };
    const leads = createLeadsService(db as never, publisher as never);
    const tasks = createActivitiesService(db as never, publisher as never);
    try {
      // Auth users are CUIDs. No CRM-local shadow user is required for a manual handoff.
      const user = () => 'c' + randomUUID().replaceAll('-', '');
      const manager = user(), first = user(), second = user();
      const lead = await leads.createLead(tenantId, {
        ...CreateLeadSchema.parse({ firstName: 'Buyer', lastName: 'QA', ownerId: first }),
        assignmentMode: 'manual', assignedBy: manager,
      });
      await leads.updateLead(tenantId, lead.id, { ownerId: first }, manager);
      await leads.updateLead(tenantId, lead.id, { ownerId: second }, manager);
      const rows = await db.activity.findMany({ where: { tenantId, leadId: lead.id, type: 'TASK' } });
      expect(rows).toHaveLength(2);
      const assignment = await tasks.createActivity(tenantId, CreateActivitySchema.parse({
        type: 'TASK', ownerId: first, subject: 'Review renewal', leadId: lead.id,
      }), undefined, manager);
      await tasks.updateActivity(tenantId, assignment.id, { ownerId: second });
      const messages = await db.outboxMessage.findMany({ where: { tenantId, eventType: 'notification.requested' } });
      // The same topic carries TASK_DUE schedules from the SQL activity
      // trigger. Count every immediate notification, including duplicates.
      const payloads = messages.map(message => message.payload as { channel?: string; reminderKey?: string });
      expect(payloads.filter(payload => payload.channel === 'in_app')).toHaveLength(4);
      expect(payloads.some(payload => payload.reminderKey === 'LEAD_UNASSIGNED')).toBe(false);
      for (const id of [first, second]) {
        const linked = rows.find(row => row.ownerId === id);
        expect(linked?.dueDate).toBeInstanceOf(Date);
        expect(payloads).toContainEqual(expect.objectContaining({ channel: 'in_app', recipientId: id, notificationType: 'lead.assigned',
          entityId: lead.id, actionUrl: '/leads/' + lead.id, metadata: { taskId: linked!.id } }));
        expect(payloads).toContainEqual(expect.objectContaining({ channel: 'in_app', recipientId: id, notificationType: 'task.assigned',
          entityId: assignment.id, actionUrl: '/tasks?taskId=' + assignment.id }));
      }
    } finally {
      await db.activity.deleteMany({ where: { tenantId } });
      await db.fieldChangeLog.deleteMany({ where: { tenantId } });
      await db.lead.deleteMany({ where: { tenantId } });
      await db.outboxMessage.deleteMany({ where: { tenantId } });
      await db.$disconnect();
    }
  });

  it('keeps the chosen open-stage forecast but requires a fresh independent approval before a regulated win', async () => {
    const db = database();
    const tenantId = randomUUID(), rep = 'c' + randomUUID().replaceAll('-', ''), manager = randomUUID();
    const app = Fastify();
    const publisher = { publish: vi.fn().mockResolvedValue(undefined) };
    const deals = createDealsService(db as never, publisher as never);
    let reviewer: string = manager;
    team.add(rep);
    app.addHook('preHandler', async request => {
      Object.assign(request, { user: { tenantId, sub: reviewer, roles: ['SALES_MANAGER'],
        permissions: ['deals:read:team', 'deals:update:team', 'deals:win_loss'] } });
    });
    try {
      await registerDealsRoutes(app, db as never, publisher as never);
      const account = await db.account.create({ data: { tenantId, name: 'QA Buyer', ownerId: rep } });
      const pipeline = await db.pipeline.create({ data: {
        tenantId, name: 'Regulated sales pipeline', type: 'regulated', currency: 'USD',
        stages: { create: [
          { tenantId, name: 'New', order: 0, probability: 10 },
          { tenantId, name: 'Discovery', order: 1, probability: 40 },
          { tenantId, name: 'Won', order: 2, probability: 100, isWon: true },
        ] },
      }, include: { stages: { orderBy: { order: 'asc' } } } });
      const deal = await db.deal.create({ data: { tenantId, name: 'Test offer', ownerId: rep, amount: 1200,
        currency: 'USD', pipelineId: pipeline.id, accountId: account.id, stageId: pipeline.stages[0]!.id } });
      const approve = (updatedAt: Date) => app.inject({ method: 'POST',
        url: '/api/v1/deals/' + deal.id + '/compliance-approval',
        payload: { reason: 'Reviewed the signed terms.', evidence: 'https://example.invalid/evidence', updatedAt: updatedAt.toISOString() },
      });
      const receipt = async () => {
        const response = await app.inject({ method: 'GET', url: '/api/v1/deals/' + deal.id });
        expect(response.statusCode, response.payload).toBe(200);
        return response.json().data.regulatoryReview;
      };
      const win = () => deals.updateDeal(tenantId, deal.id, { stageId: pipeline.stages[2]!.id, forecastCategory: 'PIPELINE' });
      const moved = await deals.updateDeal(tenantId, deal.id, { stageId: pipeline.stages[1]!.id, forecastCategory: 'COMMIT' });
      expect(await db.deal.findFirst({ where: { tenantId, id: deal.id } }))
        .toMatchObject({ stageId: pipeline.stages[1]!.id, forecastCategory: 'COMMIT', probability: 40 });
      await expect(win()).rejects.toThrow(/independent manager/);
      reviewer = rep;
      expect((await approve(moved.updatedAt)).statusCode).toBe(409);
      reviewer = manager;
      const approved = await approve(moved.updatedAt);
      expect(approved.statusCode, approved.payload).toBe(201);
      expect(await receipt()).toMatchObject({ approvedAt: expect.any(String), approvedBy: manager,
        evidence: 'https://example.invalid/evidence' });
      expect(await db.outboxMessage.findFirst({ where: {
        tenantId, aggregateId: approved.json().data.id, eventType: 'notification.requested',
      } })).toMatchObject({ key: deal.id, payload: { notificationType: 'deal.approved', recipientId: rep,
        entityId: deal.id, actionUrl: '/deals/' + deal.id } });
      await expect(deals.updateDeal(tenantId, deal.id, { ownerId: rep }, undefined, undefined, '"1970-01-01T00:00:00.000Z"'))
        .rejects.toMatchObject({ code: 'STALE_RECORD' });
      const unchanged = await app.inject({ method: 'PATCH', url: '/api/v1/deals/' + deal.id, payload: { ownerId: rep } });
      expect(unchanged.statusCode, unchanged.payload).toBe(200);
      expect(await receipt()).toMatchObject({ approvedBy: manager, evidence: 'https://example.invalid/evidence' });
      const amended = await deals.updateDeal(tenantId, deal.id, { amount: 1500 });
      await expect(win()).rejects.toThrow(/independent manager/);
      expect(await receipt()).toEqual({ approvedAt: null });
      expect((await approve(moved.updatedAt)).statusCode).toBe(409);
      expect((await approve(amended.updatedAt)).statusCode).toBe(201);
      expect(await win()).toMatchObject({ status: 'WON', forecastCategory: 'CLOSED' });
      expect(await receipt()).toMatchObject({ approvedBy: manager, evidence: 'https://example.invalid/evidence' });
    } finally {
      team.clear();
      await app.close();
      await db.outboxMessage.deleteMany({ where: { tenantId } });
      await db.fieldChangeLog.deleteMany({ where: { tenantId } });
      await db.deal.deleteMany({ where: { tenantId } });
      await db.stage.deleteMany({ where: { tenantId } });
      await db.pipeline.deleteMany({ where: { tenantId } });
      await db.account.deleteMany({ where: { tenantId } });
      await db.$disconnect();
    }
  });
});
