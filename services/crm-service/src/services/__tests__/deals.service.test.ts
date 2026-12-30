import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  BusinessRuleError,
  NotFoundError,
} from '@nexus/service-utils';
import { Prisma } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { scoreDeal } from '../../lib/ai/scoring.service.js';
import { createDealProductsService } from '../deal-products.service.js';
import { createDealsService } from '../deals.service.js';

const { mockAssertValidStageTransition } = vi.hoisted(() => ({
  mockAssertValidStageTransition: vi.fn(),
}));

vi.mock('../../lib/blueprint-client.js', () => ({
  assertValidStageTransition: mockAssertValidStageTransition,
}));

/**
 * Unit tests for the deals service (Section 34.2). All Prisma and Kafka
 * dependencies are mocked with `vi.fn()` — no DB or broker is started. We
 * exercise the branches listed in the Cursor prompt plus supporting paths
 * that guarantee the service honours multi-tenant isolation.
 */

const TENANT = 'tenant_1';
const OTHER_TENANT = 'tenant_2';

beforeEach(() => {
  mockAssertValidStageTransition.mockReset();
  mockAssertValidStageTransition.mockResolvedValue(undefined);
});

function makeDeal(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'deal_1',
    tenantId: TENANT,
    ownerId: 'user_1',
    accountId: 'acc_1',
    pipelineId: 'pipe_1',
    stageId: 'stage_1',
    stageEnteredAt: new Date('2026-01-01T00:00:00Z'),
    name: 'Acme Expansion',
    amount: new Prisma.Decimal(100_000),
    currency: 'USD',
    probability: 40,
    status: 'OPEN',
    forecastCategory: 'PIPELINE',
    expectedCloseDate: null,
    actualCloseDate: null,
    source: null,
    campaignId: null,
    customFields: {},
    tags: [] as string[],
    lostReason: null,
    lostDetail: null,
    meddicicData: {},
    meddicicScore: null,
    version: 1,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  };
}

function makeStage(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'stage_1',
    tenantId: TENANT,
    pipelineId: 'pipe_1',
    name: 'Prospecting',
    probability: 40,
    rottenDays: 14,
    ...over,
  };
}

function makePipeline(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'pipe_1',
    tenantId: TENANT,
    name: 'Default',
    isActive: true,
    ...over,
  };
}

function makeAccount(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'acc_1',
    tenantId: TENANT,
    name: 'Acme',
    ...over,
  };
}

function buildPrismaMock() {
  return {
    deal: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    account: { findFirst: vi.fn() },
    pipeline: { findFirst: vi.fn() },
    stage: { findFirst: vi.fn() },
    contact: { findMany: vi.fn(), findFirst: vi.fn() },
    dealContact: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    activity: { findMany: vi.fn() },
    note: { findMany: vi.fn() },
    quote: { count: vi.fn(), findMany: vi.fn() },
    fieldChangeLog: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn() },
    fieldPermission: { findMany: vi.fn().mockResolvedValue([]) },
    customFieldDefinition: { findMany: vi.fn().mockResolvedValue([]) },
    validationRule: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(async (ops: unknown[]) => Promise.all(ops as Promise<unknown>[])),
  };
}

function buildProducerMock() {
  return { publish: vi.fn().mockResolvedValue(undefined) } as unknown as {
    publish: ReturnType<typeof vi.fn>;
  };
}

type PrismaMock = ReturnType<typeof buildPrismaMock>;

function makeService() {
  const prisma = buildPrismaMock();
  const producer = buildProducerMock();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const service = createDealsService(prisma as any, producer as any);
  return { prisma, producer, service };
}

// ─── createDeal ──────────────────────────────────────────────────────────────

describe('regulated closing', () => {
  it('keeps the revision during scoring and discards predictions after a concurrent seller edit', async () => {
    const deal = makeDeal();
    const updateMany = vi.fn().mockResolvedValueOnce({count:1}).mockResolvedValueOnce({count:0});
    const client = {
      deal:{findFirst:vi.fn().mockResolvedValue(deal),updateMany},
      activity:{findFirst:vi.fn().mockResolvedValue(null),count:vi.fn().mockResolvedValue(0)},
      fieldChangeLog:{findMany:vi.fn().mockResolvedValue([])},
      aiModel:{findFirst:vi.fn().mockResolvedValue(null)},
    };
    await expect(scoreDeal(client as never,TENANT,deal.id)).resolves.not.toBeNull();
    expect(updateMany).toHaveBeenCalledWith({
      where:{id:deal.id,tenantId:TENANT,updatedAt:deal.updatedAt},
      data:expect.objectContaining({updatedAt:deal.updatedAt,aiScoredAt:expect.any(Date)}),
    });
    await expect(scoreDeal(client as never,TENANT,deal.id)).resolves.toBeNull();
  });

  it('rejects line-item changes that would alter an already approved win', async () => {
    const deal = makeDeal({status:'WON',pipeline:{type:'regulated'}});
    const tx = {
      deal:{findFirst:vi.fn().mockResolvedValue(deal),update:vi.fn()},
      dealProduct:{delete:vi.fn(),aggregate:vi.fn()},
    };
    const client = {
      dealProduct:{findFirst:vi.fn().mockResolvedValue({id:'line',dealId:deal.id})},
      $transaction:vi.fn(async work=>work(tx)),
    };
    const service = createDealProductsService(client as never,buildProducerMock() as never);
    await expect(service.remove(TENANT,'line')).rejects.toThrow(/approved line items/);
    expect(tx.deal.update).not.toHaveBeenCalled();
  });

  it('protects patch, board, quote and explicit wins on legacy templates', async () => {
    const {service,prisma} = makeService();
    const pipeline = makePipeline({name:'Regulated sales pipeline'});
    prisma.deal.findFirst.mockResolvedValue(makeDeal({pipeline}));
    prisma.pipeline.findFirst.mockResolvedValue(pipeline);
    prisma.stage.findFirst.mockResolvedValue(makeStage({id:'won',isWon:true}));
    await expect(service.updateDeal(TENANT,'deal_1',{stageId:'won'})).rejects.toThrow(/independent manager/);
    await expect(service.moveDealToStage(TENANT,'deal_1','won')).rejects.toThrow(/independent manager/);
    await expect(service.markDealWon(TENANT,'deal_1',{currency:'USD',total:99})).rejects.toThrow(/approved deal value/);
    await expect(service.markDealWon(TENANT,'deal_1')).rejects.toThrow(/independent manager/);
    await expect(service.updateDeal(TENANT,'deal_1',{pipelineId:'other'})).rejects.toThrow(/original pipeline/);
    expect(prisma.deal.update).not.toHaveBeenCalled();
  });
  it('permits an independently approved revision after a regulated pipeline rename', async () => {
    const {service,prisma} = makeService();
    const pipeline = makePipeline({type:'regulated', name:'Healthcare'});
    prisma.deal.findFirst.mockResolvedValue(makeDeal({pipeline}));
    prisma.stage.findFirst.mockResolvedValue(makeStage({id:'won',isWon:true}));
    prisma.fieldChangeLog.findFirst.mockResolvedValueOnce({changedBy:'user_1'}).mockResolvedValueOnce({changedBy:'manager'});
    prisma.deal.update.mockResolvedValue(makeDeal({status:'WON'}));
    await expect(service.markDealWon(TENANT,'deal_1')).rejects.toThrow(/independent manager/);
    await expect(service.markDealWon(TENANT,'deal_1')).resolves.toMatchObject({status:'WON'});
    expect(prisma.fieldChangeLog.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where:expect.objectContaining({tenantId:TENANT,objectId:'deal_1',oldValue:'1/2026-01-01T00:00:00.000Z'}),
    }));
  });
});

describe('createDeal', () => {
  let ctx: ReturnType<typeof makeService>;

  beforeEach(() => {
    ctx = makeService();
  });

  function primeOk(prisma: PrismaMock) {
    prisma.account.findFirst.mockResolvedValue(makeAccount());
    prisma.pipeline.findFirst.mockResolvedValue(makePipeline());
    prisma.stage.findFirst.mockResolvedValue(makeStage());
    prisma.contact.findMany.mockResolvedValue([]);
    prisma.deal.create.mockResolvedValue(makeDeal());
  }

  it('applies a newly required deal field before the RFQ deal can be inserted', async () => {
    primeOk(ctx.prisma);
    const draft = {
      name: 'Clinic annual subscription', accountId: 'acc_1', ownerId: 'user_1',
      pipelineId: 'pipe_1', stageId: 'stage_1', amount: 1000, currency: 'USD',
      tags: [], contactIds: [], customFields: {},
    };
    ctx.prisma.customFieldDefinition.findMany.mockResolvedValue([
      { apiKey: 'pilot_region', fieldType: 'text', required: true, options: [] },
    ]);
    await expect(ctx.service.createDeal(TENANT, draft)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', statusCode: 422,
    });
    expect(ctx.prisma.deal.create).not.toHaveBeenCalled();
    const customFields = { pilot_region: 'Cairo' };
    await ctx.service.createDeal(TENANT, { ...draft, customFields });
    expect(ctx.prisma.deal.create).toHaveBeenCalledTimes(1);
    expect(ctx.prisma.deal.create.mock.calls[0][0].data).toMatchObject({ tenantId: TENANT, customFields });
  });

  it('rejects a CLOSED category for an open deal on both create and edit', async () => {
    primeOk(ctx.prisma);
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    const input = { name: 'Test', accountId: 'acc_1', ownerId: 'user_1', pipelineId: 'pipe_1',
      stageId: 'stage_1', forecastCategory: 'CLOSED' as const, amount: 1000, currency: 'USD',
      tags: [], contactIds: [], customFields: {} };
    await expect(ctx.service.createDeal(TENANT, input)).rejects.toThrow(BusinessRuleError);
    await expect(ctx.service.updateDeal(TENANT, 'deal_1', { forecastCategory: 'CLOSED' }))
      .rejects.toThrow(BusinessRuleError);
    expect(ctx.prisma.deal.create).not.toHaveBeenCalled();
    expect(ctx.prisma.deal.update).not.toHaveBeenCalled();
  });

  it('throws NotFoundError when accountId not in tenant', async () => {
    ctx.prisma.account.findFirst.mockResolvedValue(null);
    ctx.prisma.pipeline.findFirst.mockResolvedValue(makePipeline());
    ctx.prisma.stage.findFirst.mockResolvedValue(makeStage());

    await expect(
      ctx.service.createDeal(TENANT, {
        name: 'X',
        accountId: 'acc_missing',
        pipelineId: 'pipe_1',
        stageId: 'stage_1',
        ownerId: 'user_1',
        amount: 10,
      } as never)
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('throws BusinessRuleError when stage not in pipeline', async () => {
    ctx.prisma.account.findFirst.mockResolvedValue(makeAccount());
    ctx.prisma.pipeline.findFirst.mockResolvedValue(makePipeline());
    ctx.prisma.stage.findFirst.mockResolvedValue(
      makeStage({ pipelineId: 'other_pipe' })
    );

    await expect(
      ctx.service.createDeal(TENANT, {
        name: 'X',
        accountId: 'acc_1',
        pipelineId: 'pipe_1',
        stageId: 'stage_1',
        ownerId: 'user_1',
        amount: 10,
      } as never)
    ).rejects.toBeInstanceOf(BusinessRuleError);
  });

  it('does not publish deal.created itself: the outbox write owns that event', async () => {
    primeOk(ctx.prisma);

    await ctx.service.createDeal(TENANT, {
      name: 'X',
      accountId: 'acc_1',
      pipelineId: 'pipe_1',
      stageId: 'stage_1',
      ownerId: 'user_1',
      amount: 5_000,
      currency: 'USD',
    } as never);

    // `deal.created` comes from the Prisma extension's outbox write for the same
    // insert (prisma.ts MODEL_TOPIC_MAP Deal -> TOPICS.DEALS). A second publish
    // here made every consumer see the creation twice, once with `payload.dealId`
    // and once with only the canonical row's `id`.
    const dealCreated = (ctx.producer.publish.mock.calls as unknown[][]).filter(
      (call) => (call[1] as { type?: string } | undefined)?.type === 'deal.created'
    );
    expect(dealCreated).toHaveLength(0);
  });

  it('honors an explicit zero stage probability over an optimistic form value', async () => {
    primeOk(ctx.prisma);
    ctx.prisma.stage.findFirst.mockResolvedValue(makeStage({ probability: 0 }));
    await ctx.service.createDeal(TENANT, {
      name: 'X', accountId: 'acc_1', pipelineId: 'pipe_1', stageId: 'stage_1',
      ownerId: 'user_1', amount: 10, probability: 90,
    } as never);
    expect(ctx.prisma.deal.create.mock.calls[0][0].data.probability).toBe(0);
  });

  it('sets probability from stage default when not provided', async () => {
    primeOk(ctx.prisma);
    ctx.prisma.stage.findFirst.mockResolvedValue(makeStage({ probability: 72 }));

    await ctx.service.createDeal(TENANT, {
      name: 'X',
      accountId: 'acc_1',
      pipelineId: 'pipe_1',
      stageId: 'stage_1',
      ownerId: 'user_1',
      amount: 10,
    } as never);

    expect(ctx.prisma.deal.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ probability: 72 }),
      })
    );
  });

  it('links contact IDs via DealContact create', async () => {
    primeOk(ctx.prisma);
    ctx.prisma.contact.findMany.mockResolvedValue([{ id: 'c1' }, { id: 'c2' }]);

    await ctx.service.createDeal(TENANT, {
      name: 'X',
      accountId: 'acc_1',
      pipelineId: 'pipe_1',
      stageId: 'stage_1',
      ownerId: 'user_1',
      amount: 10,
      contactIds: ['c1', 'c2'],
    } as never);

    const args = ctx.prisma.deal.create.mock.calls[0][0];
    expect(args.data.contacts.create).toEqual([
      { tenantId: TENANT, contactId: 'c1', isPrimary: true },
      { tenantId: TENANT, contactId: 'c2', isPrimary: false },
    ]);
  });
});

// ─── markDealWon ─────────────────────────────────────────────────────────────

describe('markDealWon', () => {
  let ctx: ReturnType<typeof makeService>;

  beforeEach(() => {
    ctx = makeService();
    ctx.prisma.stage.findFirst.mockResolvedValue(makeStage({ id: 'won', isWon: true }));
  });

  it('refuses to bypass Blueprint when the pipeline has no terminal stage', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.stage.findFirst.mockResolvedValue(null);
    await expect(ctx.service.markDealWon(TENANT, 'deal_1')).rejects.toThrow(/Configure a Won/);
    await expect(ctx.service.markDealLost(TENANT, 'deal_1', 'Price')).rejects.toThrow(/Configure a Lost/);
    expect(ctx.prisma.deal.update).not.toHaveBeenCalled();
    expect(ctx.producer.publish).not.toHaveBeenCalled();
  });

  it('throws BusinessRuleError when deal is LOST', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal({ status: 'LOST' }));
    await expect(ctx.service.markDealWon(TENANT, 'deal_1')).rejects.toBeInstanceOf(
      BusinessRuleError
    );
  });

  it('requires configured evidence on the direct won action before updating or publishing', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.validationRule.findMany.mockResolvedValue([{
      condition: { field: 'status', op: 'eq', value: 'WON' },
      requirement: { field: 'customFields.approver', rule: 'required' },
      errorMessage: 'Set the approver first',
    }]);
    await expect(ctx.service.markDealWon(TENANT, 'deal_1')).rejects.toThrow('Set the approver first');
    expect(ctx.prisma.deal.update).not.toHaveBeenCalled();
    expect(ctx.producer.publish).not.toHaveBeenCalled();
  });

  it('sets status=WON, probability=100, actualCloseDate', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.deal.update.mockResolvedValue(
      makeDeal({ status: 'WON', probability: 100 })
    );

    await ctx.service.markDealWon(TENANT, 'deal_1');

    const args = ctx.prisma.deal.update.mock.calls[0][0];
    expect(args.data.status).toBe('WON');
    expect(args.data.probability).toBe(100);
    expect(args.data.actualCloseDate).toBeInstanceOf(Date);
    expect(args.data.forecastCategory).toBe('CLOSED');
    expect(args.data.version).toEqual({ increment: 1 });
  });

  it('publishes deal.won with correct payload', async () => {
    ctx.prisma.dealContact.findFirst.mockResolvedValue({ contactId: 'buyer' });
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.deal.update.mockResolvedValue(
      makeDeal({ status: 'WON', probability: 100, currency: 'EUR' })
    );

    await ctx.service.markDealWon(TENANT, 'deal_1');

    const [topic, event] = ctx.producer.publish.mock.calls[0];
    expect(topic).toContain('deals');
    expect(event.type).toBe('deal.won');
    expect(event.payload).toMatchObject({
      dealId: 'deal_1',
      ownerId: 'user_1',
      accountId: 'acc_1',
      currency: 'EUR',
      primaryContactId: 'buyer',
      amountExact: '100000',
      amount: 100_000,
    });
  });

  it('is idempotent when already WON', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal({ status: 'WON' }));
    const result = await ctx.service.markDealWon(TENANT, 'deal_1');
    expect(result.status).toBe('WON');
    expect(ctx.prisma.deal.update).not.toHaveBeenCalled();
    expect(ctx.producer.publish).not.toHaveBeenCalled();
  });

  it('throws NotFoundError when deal not in tenant', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(null);
    await expect(
      ctx.service.markDealWon(OTHER_TENANT, 'deal_1')
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('enforces Blueprint transition and moves deal to pipeline isWon stage when defined', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal({ stageId: 'stage_open' }));
    ctx.prisma.stage.findFirst.mockResolvedValue({
      id: 'stage_won',
      tenantId: TENANT,
      pipelineId: 'pipe_1',
      isWon: true,
      isLost: false,
      probability: 100,
    });
    ctx.prisma.deal.update.mockResolvedValue(
      makeDeal({ status: 'WON', stageId: 'stage_won', probability: 100 })
    );

    await ctx.service.markDealWon(TENANT, 'deal_1');

    expect(mockAssertValidStageTransition).toHaveBeenCalledWith(
      TENANT,
      'pipe_1',
      'stage_open',
      'stage_won',
      expect.objectContaining({ amount: 100_000, name: 'Acme Expansion' }),
      { toStageIsTerminal: true }
    );
    expect(ctx.prisma.deal.update.mock.calls[0][0].data.stageId).toBe('stage_won');
    expect(ctx.producer.publish.mock.calls[0][1].payload).toMatchObject({
      dealId: 'deal_1',
      stageId: 'stage_won',
      pipelineId: 'pipe_1',
      probability: 100,
    });
  });

  it('blocks markDealWon when Blueprint rejects transition to the Won stage', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal({ stageId: 'stage_open' }));
    ctx.prisma.stage.findFirst.mockResolvedValue({
      id: 'stage_won',
      tenantId: TENANT,
      pipelineId: 'pipe_1',
      isWon: true,
      isLost: false,
      probability: 100,
    });
    mockAssertValidStageTransition.mockRejectedValueOnce(
      new BusinessRuleError('Blueprint requires accepted quote before Closed Won')
    );

    await expect(ctx.service.markDealWon(TENANT, 'deal_1')).rejects.toThrow(
      /Blueprint requires accepted quote/
    );
    expect(ctx.prisma.deal.update).not.toHaveBeenCalled();
    expect(ctx.producer.publish).not.toHaveBeenCalled();
  });
});

// ─── moveDealToStage ─────────────────────────────────────────────────────────

describe('moveDealToStage', () => {
  let ctx: ReturnType<typeof makeService>;

  beforeEach(() => {
    ctx = makeService();
  });

  it('throws BusinessRuleError when stage is in different pipeline', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.stage.findFirst.mockResolvedValue(
      makeStage({ id: 'stage_x', pipelineId: 'other_pipe' })
    );

    await expect(
      ctx.service.moveDealToStage(TENANT, 'deal_1', 'stage_x')
    ).rejects.toBeInstanceOf(BusinessRuleError);
  });

  it('requires a real reason before closing a deal as lost', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.stage.findFirst.mockResolvedValue(makeStage({ id: 'stage_2', isLost: true }));
    ctx.prisma.dealContact.findMany.mockResolvedValue([]);
    ctx.prisma.activity.findMany.mockResolvedValue([]);
    for (const loss of [undefined, { reason: ' ' }, { reason: 'Moved to lost stage' }]) {
      await expect(ctx.service.moveDealToStage(TENANT, 'deal_1', 'stage_2', loss))
        .rejects.toBeInstanceOf(BusinessRuleError);
    }
    expect(ctx.prisma.deal.update).not.toHaveBeenCalled();
    expect(ctx.producer.publish).not.toHaveBeenCalled();
  });

  it('publishes deal.stage_changed with previousStageId and newStageId', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.stage.findFirst.mockResolvedValue(
      makeStage({ id: 'stage_2', probability: 60 })
    );
    ctx.prisma.deal.update.mockResolvedValue(
      makeDeal({ stageId: 'stage_2', probability: 60 })
    );
    ctx.prisma.dealContact.findMany.mockResolvedValue([]);
    ctx.prisma.activity.findMany.mockResolvedValue([]);

    await ctx.service.moveDealToStage(TENANT, 'deal_1', 'stage_2');

    const [, event] = ctx.producer.publish.mock.calls[0];
    expect(event.type).toBe('deal.stage_changed');
    expect(event.payload).toMatchObject({
      dealId: 'deal_1',
      previousStageId: 'stage_1',
      newStageId: 'stage_2',
      ownerId: 'user_1',
    });
    expect(mockAssertValidStageTransition).toHaveBeenCalledWith(
      TENANT,
      'pipe_1',
      'stage_1',
      'stage_2',
      expect.objectContaining({
        amount: 100000,
        name: 'Acme Expansion',
      }),
      // BL-2: destination-stage terminal flag drives fail-closed behaviour on outage.
      expect.objectContaining({ toStageIsTerminal: expect.any(Boolean) })
    );
  });

  it('blocks the transition when blueprint validation rejects it', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.stage.findFirst.mockResolvedValue(
      makeStage({ id: 'stage_2', probability: 60 })
    );
    ctx.prisma.dealContact.findMany.mockResolvedValue([]);
    ctx.prisma.activity.findMany.mockResolvedValue([]);
    mockAssertValidStageTransition.mockRejectedValueOnce(
      new BusinessRuleError('Stage transition blocked: quote required')
    );

    await expect(ctx.service.moveDealToStage(TENANT, 'deal_1', 'stage_2')).rejects.toBeInstanceOf(
      BusinessRuleError
    );

    expect(ctx.prisma.deal.update).not.toHaveBeenCalled();
    expect(ctx.producer.publish).not.toHaveBeenCalled();
  });

  it('returns existing deal unchanged when stageId is the same', async () => {
    const existing = makeDeal({ stageId: 'stage_1' });
    ctx.prisma.deal.findFirst.mockResolvedValue(existing);
    ctx.prisma.stage.findFirst.mockResolvedValue(makeStage({ id: 'stage_1' }));

    const result = await ctx.service.moveDealToStage(TENANT, 'deal_1', 'stage_1');

    expect(result).toBe(existing);
    expect(ctx.prisma.deal.update).not.toHaveBeenCalled();
    expect(ctx.producer.publish).not.toHaveBeenCalled();
  });
});

// ─── getDealTimeline ─────────────────────────────────────────────────────────

describe('getDealTimeline', () => {
  let ctx: ReturnType<typeof makeService>;

  beforeEach(() => {
    ctx = makeService();
  });

  it('merges activities and notes sorted newest-first', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.activity.findMany.mockResolvedValue([
      {
        id: 'a1',
        type: 'CALL',
        subject: 'Call with champion',
        description: 'discussed pricing',
        status: 'COMPLETED',
        priority: 'NORMAL',
        dueDate: null,
        outcome: 'positive',
        ownerId: 'user_1',
        createdAt: new Date('2026-03-02T12:00:00Z'),
      },
    ]);
    ctx.prisma.note.findMany.mockResolvedValue([
      {
        id: 'n1',
        content: 'Recap',
        isPinned: false,
        authorId: 'user_1',
        createdAt: new Date('2026-03-03T09:00:00Z'),
      },
      {
        id: 'n2',
        content: 'Older note',
        isPinned: true,
        authorId: 'user_1',
        createdAt: new Date('2026-02-01T09:00:00Z'),
      },
    ]);

    const page1 = await ctx.service.getDealTimeline(TENANT, 'deal_1', {
      page: 1,
      limit: 10,
    });

    expect(page1.total).toBe(3);
    expect(page1.data.map((e) => e.id)).toEqual([
      'note:n1',
      'activity:a1',
      'note:n2',
    ]);
  });

  it('paginates correctly', async () => {
    ctx.prisma.deal.findFirst.mockResolvedValue(makeDeal());
    ctx.prisma.activity.findMany.mockResolvedValue(
      Array.from({ length: 3 }, (_, i) => ({
        id: `a${i}`,
        type: 'TASK',
        subject: `task ${i}`,
        description: null,
        status: 'PLANNED',
        priority: 'NORMAL',
        dueDate: null,
        outcome: null,
        ownerId: 'user_1',
        createdAt: new Date(Date.UTC(2026, 0, i + 1)),
      }))
    );
    ctx.prisma.note.findMany.mockResolvedValue([]);

    const page1 = await ctx.service.getDealTimeline(TENANT, 'deal_1', {
      page: 1,
      limit: 2,
    });
    const page2 = await ctx.service.getDealTimeline(TENANT, 'deal_1', {
      page: 2,
      limit: 2,
    });

    expect(page1.data).toHaveLength(2);
    expect(page2.data).toHaveLength(1);
    expect(page1.total).toBe(3);
    expect(page1.totalPages).toBe(2);
    expect(page1.hasNextPage).toBe(true);
    expect(page2.hasPrevPage).toBe(true);
  });
});

it('intersects owner selection with a team grant and applies the forecast window before paging', async () => {
  const { service, prisma } = makeService();
  prisma.deal.count.mockResolvedValue(4);
  prisma.deal.findMany.mockResolvedValue([makeDeal({ stage: { probability: 0 } })]);
  const start = new Date('2026-10-01T00:00:00Z');
  const end = new Date('2026-12-31T23:59:59.999Z');
  const ownershipWhere = { ownerId: { in: ['me', 'team'] } };
  const result = await service.listDeals(TENANT, { ownerId: 'other', status: 'OPEN', forecastWindow: { start, end } },
    { page: 2, limit: 3, sortDir: 'asc' }, { ownershipWhere });
  expect(result.data[0].probability).toBe(0);
  expect(result.data[0]).not.toHaveProperty('stage');
  expect(prisma.deal.findMany).toHaveBeenCalledWith(expect.objectContaining({
    skip: 3, take: 3, where: { tenantId: TENANT, isWorkspaceSample: false, ownerId: 'other', AND: [ownershipWhere],
      status: 'OPEN', deletedAt: null, forecastCategory: { in: ['PIPELINE', 'BEST_CASE', 'COMMIT'] },
      expectedCloseDate: { gte: start, lte: end } },
  }));
});


it.each(['WON', 'LOST'])('reopens %s through a generic edit and emits a single reversal', async status => {
  const { prisma, producer, service } = makeService();
  prisma.deal.findFirst.mockResolvedValue(makeDeal({ status, probability: 100 }));
  prisma.stage.findFirst.mockResolvedValue(makeStage({ id: 'open', probability: 15 }));
  prisma.pipeline.findFirst.mockResolvedValue(makePipeline());
  prisma.deal.update.mockImplementation(({ data }) => makeDeal({ ...data, version: 2, stageId: 'open' }));
  await service.updateDeal(TENANT, 'deal_1', { stageId: 'open', probability: 100 } as never);
  expect(prisma.deal.update.mock.calls[0][0].data).toMatchObject({
    status: 'OPEN', probability: 15, forecastCategory: 'PIPELINE', actualCloseDate: null,
  });
  const events = producer.publish.mock.calls.filter(([, e]) => e.type === 'deal.reopened');
  expect(events).toHaveLength(1);
  expect(events[0][1]).toMatchObject({ tenantId: TENANT, payload: {
    dealId: 'deal_1', previousStatus: status, status: 'OPEN', probability: 15, dealVersion: 2,
  } });
});

it('clones a terminal deal into an open stage with the destination forecast', async () => {
  const { prisma, service } = makeService();
  prisma.deal.findFirst.mockResolvedValue(makeDeal({ status: 'WON', forecastCategory: 'CLOSED', probability: 100 }));
  prisma.stage.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(makeStage({ id: 'open', probability: 20 }));
  await service.cloneDeal(TENANT, 'deal_1');
  expect(prisma.deal.create.mock.calls[0][0].data).toMatchObject({
    stageId: 'open', probability: 20, forecastCategory: 'PIPELINE', status: 'OPEN',
  });
});

it('validates the proposed evidence, amount and close date before changing a stage', async () => {
  const { prisma, service } = makeService();
  prisma.deal.findFirst.mockResolvedValue(makeDeal());
  prisma.stage.findFirst.mockResolvedValue(makeStage({ id: 'proposal', requiredFields: ['customFields.economicBuyer', 'customFields.decision'] }));
  prisma.pipeline.findFirst.mockResolvedValue(makePipeline());
  prisma.deal.update.mockImplementation(({ data }) => makeDeal({ ...data, version: 2, stageId: 'proposal' }));
  const draft = { stageId: 'proposal', amount: 2000, name: 'Renewal', expectedCloseDate: '2027-03-01T00:00:00.000Z' };
  await expect(service.updateDeal(TENANT, 'deal_1', draft)).rejects.toThrow(/customFields.economicBuyer, customFields.decision/);
  expect(prisma.deal.update).not.toHaveBeenCalled();
  prisma.fieldPermission.findMany.mockResolvedValueOnce([{ field: 'customFields', canEdit: false }]);
  await expect(service.updateDeal(TENANT, 'deal_1', {
    ...draft, customFields: { economicBuyer: 'Amina', decision: 'Committee' },
  }, undefined, ['SALES_REP'])).rejects.toThrow(/customFields.economicBuyer, customFields.decision/);
  expect(prisma.deal.update).not.toHaveBeenCalled();
  await service.updateDeal(TENANT, 'deal_1', { ...draft, customFields: { economicBuyer: 'Amina', decision: 'Committee' } });
  expect(mockAssertValidStageTransition).toHaveBeenCalledWith(TENANT, 'pipe_1', 'stage_1', 'proposal',
    expect.objectContaining({
      name: 'Renewal', amount: 2000, expectedCloseDate: draft.expectedCloseDate,
      customFields: { economicBuyer: 'Amina', decision: 'Committee' },
    }), expect.any(Object));
});
