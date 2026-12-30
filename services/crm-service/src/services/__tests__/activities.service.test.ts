import { describe, it, expect, beforeEach, vi } from 'vitest';
import { BusinessRuleError, NotFoundError } from '@nexus/service-utils';
import { createActivitiesService } from '../activities.service.js';

const TENANT = 'tenant_1';

function makePrisma() {
  return {
    idempotencyKey: { findFirst: vi.fn() },
    outboxMessage: { create: vi.fn() },
    $transaction(run: (tx: unknown) => Promise<unknown>) { return run(this); },
    deal: { findFirst: vi.fn(async () => ({ id: 'deal_1' })) },
    contact: { findFirst: vi.fn(async () => null) },
    lead: { findFirst: vi.fn(async () => null) },
    account: { findFirst: vi.fn(async () => null) },
    activity: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'act_1',
        ...data,
        status: 'PLANNED',
        completedAt: null,
      })),
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (where.id === 'missing') return null;
        if (where.id === 'done') return { id: 'done', status: 'COMPLETED' };
        if (where.id === 'cancelled') return { id: 'cancelled', status: 'CANCELLED' };
        return {
          id: where.id,
          customFields: where.id === 'visit' ? {siteVisit:true, visitStart:'2026-02-01T10:00:00Z'} :
            where.id === 'planned-visit' ? {siteVisit:true} : {},
          tenantId: TENANT,
          ownerId: 'u1',
          type: 'TASK',
          status: 'PLANNED',
          dealId: 'deal_1',
          completedAt: null,
        };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
        id: where.id,
        tenantId: TENANT,
        ownerId: 'u1',
        type: 'TASK',
        status: data.status ?? 'COMPLETED',
        dealId: 'deal_1',
        completedAt: data.completedAt,
        outcome: data.outcome,
      })),
      findMany: vi.fn(async () => [
        { id: 'a1', status: 'PLANNED', dueDate: new Date(Date.now() + 3600_000) },
        { id: 'a2', status: 'PLANNED', dueDate: new Date(Date.now() + 2 * 3600_000) },
      ]),
      count: vi.fn(async () => 2),
    },
  };
}

function makeProducer() {
  return { publish: vi.fn(async () => undefined) };
}

describe('createActivity', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let producer: ReturnType<typeof makeProducer>;
  let svc: ReturnType<typeof createActivitiesService>;

  beforeEach(() => {
    prisma = makePrisma();
    producer = makeProducer();
    svc = createActivitiesService(prisma as never, producer as never);
  });

  it('validates dealId belongs to tenant — throws NotFoundError if not', async () => {
    prisma.deal.findFirst = vi.fn(async () => null) as never;
    await expect(
      svc.createActivity(TENANT, {
        type: 'TASK',
        subject: 'x',
        ownerId: 'u1',
        dealId: 'deal_404',
        priority: 'NORMAL',
        customFields: {},
      })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('publishes activity.created event with correct payload', async () => {
    await svc.createActivity(TENANT, {
      type: 'TASK',
      subject: 'Follow up',
      ownerId: 'u1',
      dealId: 'deal_1',
      priority: 'NORMAL',
      customFields: {},
    });
    expect(producer.publish).not.toHaveBeenCalled();
    expect(prisma.outboxMessage.create).toHaveBeenCalledWith(
      { data: expect.objectContaining({
        topic: expect.any(String), eventType: 'activity.created',
        tenantId: TENANT,
        payload: expect.objectContaining({ dealId: 'deal_1' }),
      }) }
    );
  });

  it('stores dueDate as Date object', async () => {
    await svc.createActivity(TENANT, {
      type: 'TASK',
      subject: 'Due soon',
      ownerId: 'u1',
      dealId: 'deal_1',
      dueDate: '2026-12-01T00:00:00.000Z',
      priority: 'NORMAL',
      customFields: {},
    });
    expect(prisma.activity.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ dueDate: expect.any(Date) }),
      })
    );
  });
});

describe('completeActivity', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let producer: ReturnType<typeof makeProducer>;
  let svc: ReturnType<typeof createActivitiesService>;

  beforeEach(() => {
    prisma = makePrisma();
    producer = makeProducer();
    svc = createActivitiesService(prisma as never, producer as never);
  });

  it('server-stamps arrival and prevents completing a visit through a generic edit', async () => {
    await expect(svc.updateActivity(TENANT, 'planned-visit', {status:'COMPLETED'})).rejects.toBeInstanceOf(BusinessRuleError);
    const before = Date.now();
    await svc.updateActivity(TENANT, 'planned-visit', {status:'IN_PROGRESS',customFields:{
      visitArrival:'  Office  ',visitStart:'1999-01-01T00:00:00Z',visitDeparture:'Bypass',
    }});
    const fields = prisma.activity.update.mock.calls[0]![0].data.customFields as Record<string, string>;
    expect(fields).toMatchObject({siteVisit:true,visitArrival:'Office'});
    expect(fields.visitDeparture).toBeUndefined();
    expect(Date.parse(fields.visitStart!)).toBeGreaterThanOrEqual(before);
  });

  it('requires arrival and departure for fulfilled visits and preserves the arrival alongside the brief', async () => {
    await expect(svc.completeActivity(TENANT, 'planned-visit', 'FULFILLED', undefined,
      { departure: 'Reception' })).rejects.toBeInstanceOf(BusinessRuleError);
    await expect(svc.completeActivity(TENANT, 'visit', 'FULFILLED')).rejects.toBeInstanceOf(BusinessRuleError);
    expect(prisma.activity.update).not.toHaveBeenCalled();
    await svc.completeActivity(TENANT, 'visit', 'FULFILLED', undefined, {departure:'Reception', brief:'Demo given'});
    expect(prisma.activity.update.mock.calls[0]![0].data.customFields).toMatchObject({
      siteVisit: true, visitStart:'2026-02-01T10:00:00Z', visitDeparture:'Reception',
      visitEnd:expect.any(String), completionBrief:'Demo given',
    });
  });

  it('throws BusinessRuleError when already DONE', async () => {
    await expect(svc.completeActivity(TENANT, 'done', 'ok')).rejects.toBeInstanceOf(BusinessRuleError);
  });

  it('throws BusinessRuleError when CANCELLED', async () => {
    await expect(svc.completeActivity(TENANT, 'cancelled', 'ok')).rejects.toBeInstanceOf(BusinessRuleError);
  });

  it('requires an actual future task for a callback and rejects a status-only bypass', async () => {
    await expect(svc.completeActivity(TENANT, 'act_1', 'CALLBACK_REQUESTED')).rejects.toBeInstanceOf(BusinessRuleError);
    await expect(svc.updateActivity(TENANT, 'act_1', { status: 'COMPLETED', outcome: 'CALLBACK_REQUESTED' }))
      .rejects.toBeInstanceOf(BusinessRuleError);
    await expect(svc.completeActivity(TENANT, 'act_1', 'CALLBACK_REQUESTED', {
      requestId: 'r', subject: 'Call', dueDate: new Date(Date.now() - 60_000).toISOString(),
    })).rejects.toBeInstanceOf(BusinessRuleError);
    expect(prisma.activity.update).not.toHaveBeenCalled();
    expect(prisma.outboxMessage.create).not.toHaveBeenCalled();
  });

  it('rejects snoozing closed work or moving deadlines into the past', async () => {
    for (const id of ['done', 'cancelled']) {
      await expect(svc.rescheduleActivity(TENANT, id, new Date(Date.now() + 10000).toISOString()))
        .rejects.toThrow('Cannot reschedule');
    }
    await expect(svc.rescheduleActivity(TENANT, 'act_1', new Date(0).toISOString()))
      .rejects.toThrow('Choose a future due date');
  });

  it('sets completedAt to now and stores outcome', async () => {
    const res = await svc.completeActivity(TENANT, 'act_1', 'Completed successfully');
    expect((res as { completedAt?: Date | null }).completedAt).toBeTruthy();
    expect((res as { outcome?: string }).outcome).toBe('Completed successfully');
  });

  it('clears completion on reopening and records it on ordinary status changes', async () => {
    await svc.updateActivity(TENANT, 'done', { status: 'PLANNED' });
    expect(prisma.activity.update.mock.calls[0][0].data.completedAt).toBeNull();
    await svc.updateActivity(TENANT, 'act_1', { status: 'COMPLETED' });
    expect(prisma.activity.update.mock.calls[1][0].data.completedAt).toBeInstanceOf(Date);
  });

  it('publishes activity.completed with dealId in payload', async () => {
    await svc.completeActivity(TENANT, 'act_1', 'Done');
    expect(producer.publish).not.toHaveBeenCalled();
    expect(prisma.outboxMessage.create).toHaveBeenCalledWith(
      { data: expect.objectContaining({
        topic: expect.any(String), eventType: 'activity.completed',
        payload: expect.objectContaining({ dealId: 'deal_1' }),
      }) }
    );
  });
});

describe('getUpcomingActivities', () => {
  it('returns only OPEN activities due within daysAhead window', async () => {
    const prisma = makePrisma();
    const svc = createActivitiesService(prisma as never, makeProducer() as never);
    const res = await svc.getUpcomingActivities(TENANT, 'u1', 7);
    expect(res.every((a) => (a as { status: string }).status === 'PLANNED')).toBe(true);
  });

  it('orders by dueDate asc', async () => {
    const prisma = makePrisma();
    const svc = createActivitiesService(prisma as never, makeProducer() as never);
    await svc.getUpcomingActivities(TENANT, 'u1', 7);
    expect(prisma.activity.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { dueDate: 'asc' } })
    );
  });
});
