import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockAssertValidStageTransition } = vi.hoisted(() => ({
  mockAssertValidStageTransition: vi.fn(),
}));

vi.mock('../lib/blueprint-client.js', () => ({
  assertValidStageTransition: mockAssertValidStageTransition,
}));

import { projectEngagementTimelineEvent } from './engagement-timeline.consumer.js';
import { getEventType, MODEL_TOPIC_MAP } from '../prisma.js';
import { resolvers } from '../graphql/resolvers.js';
import { buildContext } from '../graphql/context.js';
import { createDealsService } from '../services/deals.service.js';

/**
 * The deal timeline tab promises a history: "Activities, quotes and stage changes
 * will appear here". Until these projections existed, nothing wrote the deal's own
 * lifecycle into that history, so a brand-new deal opened to an empty tab.
 *
 * These tests walk the two halves of the chain with real code on both sides - the
 * real GraphQL resolver and the real deals service on the write side, the real
 * projector on the read side - and mock only the transport (the relay) and the
 * database. The event shape is not hand-copied: the type comes from crm's own
 * `getEventType`, which is what the Prisma extension uses when it writes the
 * outbox row.
 */

const TENANT = 'tenant_1';

/**
 * A token the context factory will actually verify.
 *
 * The GraphQL resolvers now refuse a call with no verified tenant, so a test that walks
 * the real GraphQL path has to walk it the way a client does: with a bearer token. This
 * signs one with the same HS256 secret `verifyBearerToken` reads.
 */
function bearer(claims: Record<string, unknown>): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const secret = process.env.JWT_SECRET as string;
  const head = encode({ alg: 'HS256', typ: 'JWT' });
  const body = encode({ email: 'user_1@example.test', roles: ['ADMIN'], ...claims });
  const signature = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `Bearer ${head}.${body}.${signature}`;
}

const PRINCIPAL = { sub: 'user_1', tenantId: TENANT, email: 'user_1@example.test', roles: ['ADMIN'] };

process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-for-deal-timeline-projection';

beforeEach(() => {
  mockAssertValidStageTransition.mockReset();
  mockAssertValidStageTransition.mockResolvedValue(undefined);
});

/** Activity table with just enough of Prisma's shape for the projector. */
function makeActivityStore() {
  const rows: Array<Record<string, any>> = [];
  const prisma = {
    activity: {
      findFirst: vi.fn(async ({ where }: any) => {
        const sourceId = where?.customFields?.equals;
        return rows.find((row) => row.customFields?.sourceEventId === sourceId) ?? null;
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `activity_${rows.length + 1}`, ...data };
        rows.push(row);
        return { id: row.id };
      }),
    },
    contact: { findFirst: vi.fn(async () => null) },
  };
  return { prisma, rows };
}

function makeDeal(over: Record<string, unknown> = {}) {
  return {
    id: 'deal_1',
    tenantId: TENANT,
    ownerId: 'user_1',
    accountId: 'acc_1',
    pipelineId: 'pipe_1',
    stageId: 'stage_1',
    name: 'Acme Expansion',
    amount: 100_000,
    currency: 'USD',
    probability: 40,
    status: 'OPEN',
    lostReason: null,
    expectedCloseDate: null,
    version: 1,
    ...over,
  };
}

function makeDealsServiceHarness() {
  const published: Array<Record<string, any>> = [];
  const prisma = {
    deal: {
      findFirst: vi.fn(async () => makeDeal()),
      update: vi.fn(async ({ data }: any) => makeDeal({ ...data })),
    },
    stage: {
      findFirst: vi.fn(async () => ({
        id: 'stage_2',
        tenantId: TENANT,
        pipelineId: 'pipe_1',
        name: 'Qualified',
        probability: 60,
        isWon: false,
        isLost: false,
      })),
    },
    dealContact: { findMany: vi.fn(async () => []) },
    activity: { findMany: vi.fn(async () => []) },
  };
  const producer = {
    publish: vi.fn(async (topic: string, event: Record<string, any>) => {
      published.push({ topic, ...event });
    }),
  };
  return {
    service: createDealsService(prisma as any, producer as any),
    published,
  };
}

describe('deal timeline projection', () => {
  it('gives a deal created through the GraphQL path a timeline entry', async () => {
    const { prisma: activityPrisma, rows } = makeActivityStore();

    // The path the web app actually takes: the GraphQL mutation, whose
    // `ctx.prisma.deal.create` is the extended crm client.
    const createdDeal = makeDeal({ id: 'deal_gql_1', name: 'Acme Expansion' });
    const gqlPrisma = { deal: { create: vi.fn(async () => createdDeal) } };
    const record = await (resolvers as any).Mutation.createDeal(
      {},
      { input: { name: 'Acme Expansion' } },
      { prisma: gqlPrisma, tenantId: TENANT, userId: 'user_1', jwt: PRINCIPAL }
    );
    expect(record).toBeTruthy();
    expect(gqlPrisma.deal.create).toHaveBeenCalledTimes(1);

    // What that insert puts on the wire: crm's Prisma extension writes the outbox
    // row for Deal creates and the relay publishes it. Same mapping, no hand copy.
    const eventType = getEventType('Deal', 'create');
    expect(eventType).toBe('deal.created');
    expect(MODEL_TOPIC_MAP.Deal).toBeTruthy();

    const result = await projectEngagementTimelineEvent(activityPrisma as any, {
      eventId: 'outbox_1',
      type: eventType as string,
      tenantId: TENANT,
      payload: createdDeal,
    });

    expect(result.status).toBe('projected');
    expect(rows).toHaveLength(1);
    expect(rows[0].dealId).toBe('deal_gql_1');
    expect(rows[0].tenantId).toBe(TENANT);
    expect(rows[0].subject).toContain('Deal created');
    expect(JSON.stringify(rows[0])).not.toContain('Amount:');
    expect(rows[0].customFields.timelineSource).toBe('deal');
  });

  it('adds a second entry when the deal moves stage', async () => {
    const { prisma: activityPrisma, rows } = makeActivityStore();

    await projectEngagementTimelineEvent(activityPrisma as any, {
      eventId: 'outbox_1',
      type: 'deal.created',
      tenantId: TENANT,
      payload: makeDeal({ id: 'deal_1' }),
    });
    expect(rows).toHaveLength(1);

    // The real service publishes the move; the projector consumes what it sends.
    const { service, published } = makeDealsServiceHarness();
    await service.moveDealToStage(TENANT, 'deal_1', 'stage_2');

    const stageEvent = published.find((event) => event.type === 'deal.stage_changed');
    expect(stageEvent).toBeDefined();
    expect(stageEvent!.payload).toMatchObject({
      dealId: 'deal_1',
      previousStageId: 'stage_1',
      newStageId: 'stage_2',
    });

    const projected = await projectEngagementTimelineEvent(activityPrisma as any, {
      eventId: 'outbox_2',
      type: 'deal.stage_changed',
      tenantId: TENANT,
      payload: stageEvent!.payload,
    });

    expect(projected.status).toBe('projected');
    expect(rows.filter((row) => row.dealId === 'deal_1')).toHaveLength(2);
    expect(rows[1].subject).toBe('Deal stage changed');
    expect(JSON.stringify(rows[1])).not.toContain('From: stage_1');
  });

  it('gives the resolver the server\'s own client, and that client is the extended one', async () => {
    // The projection above depends on the Prisma extension having published
    // `deal.created` for the resolver's insert. That only happens if the resolver
    // is handed the extended client the server registered, so pin the wiring: the
    // context factory `registerGraphQL` installs hands through the exact client it
    // was given, and the resolver works on that one rather than re-deriving a
    // client of its own.
    //
    // The other half of the guard is the type: `buildContext` and `registerGraphQL`
    // take `CrmPrisma`, not `any`, so handing GraphQL a raw PrismaClient stops
    // compiling at the call site instead of quietly going silent at runtime.
    const client = { deal: { create: vi.fn(async () => makeDeal({ id: 'deal_wired' })) } };
    const createContext = buildContext(client as never);
    const ctx = await createContext({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { authorization: bearer(PRINCIPAL) },
      }),
    });

    expect(ctx.prisma).toBe(client);

    await (resolvers as any).Mutation.createDeal({}, { input: { name: 'Wired' } }, ctx);
    expect(client.deal.create).toHaveBeenCalledTimes(1);
  });

  it('does not write the same deal.created twice when the relay republishes it', async () => {
    const { prisma: activityPrisma, rows } = makeActivityStore();
    const payload = makeDeal({ id: 'deal_1' });

    const first = await projectEngagementTimelineEvent(activityPrisma as any, {
      eventId: 'outbox_1',
      type: 'deal.created',
      tenantId: TENANT,
      payload,
    });
    // A redelivery arrives with a different relay event id; the natural key is
    // what has to hold, or one creation becomes two timeline rows.
    const second = await projectEngagementTimelineEvent(activityPrisma as any, {
      eventId: 'outbox_1_retry',
      type: 'deal.created',
      tenantId: TENANT,
      payload,
    });

    expect(first.status).toBe('projected');
    expect(second).toMatchObject({ status: 'duplicate', sourceEventId: 'deal:deal_1:created' });
    expect(rows).toHaveLength(1);
  });
});
