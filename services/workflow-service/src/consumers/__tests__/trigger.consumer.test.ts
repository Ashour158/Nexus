import { usageGuard } from '@nexus/service-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Defect 1 (audit at 37a3505): the event-keyed trigger consumer had no
 * idempotency, so the same `deal.created` delivered twice started two
 * executions of the same workflow.
 *
 * These tests drive the REAL handler that `startTriggerConsumer` registers and
 * assert on rows the real executions service and the real workflow executor
 * wrote. Only two things are stood in for:
 *   - the Kafka transport (a unit test has no broker), via a consumer stand-in
 *     that records handlers and dispatches to them exactly like
 *     NexusConsumer.processMessage does;
 *   - the database, via an in-memory Prisma stand-in that enforces the same
 *     unique index the migration creates — including the P2002 error code, so
 *     the duplicate-suppression path under test is the production one.
 */

const kafka = vi.hoisted(() => {
  type Handler = (event: unknown, raw?: unknown) => Promise<void>;

  class FakeNexusConsumer {
    static instances: FakeNexusConsumer[] = [];
    handlers = new Map<string, Handler[]>();

    constructor(public readonly groupId: string) {
      FakeNexusConsumer.instances.push(this);
    }

    on(eventType: string, handler: Handler): this {
      const list = this.handlers.get(eventType) ?? [];
      list.push(handler);
      this.handlers.set(eventType, list);
      return this;
    }

    async subscribe(): Promise<void> {}

    async start(): Promise<void> {}

    async disconnect(): Promise<void> {}

    /** Deliver one event the way NexusConsumer.processMessage dispatches it. */
    async deliver(event: { type: string } & Record<string, unknown>): Promise<void> {
      for (const handler of this.handlers.get(event.type) ?? []) {
        await handler(event, { offset: '0' });
      }
    }
  }

  return { FakeNexusConsumer };
});

vi.mock('@nexus/kafka', () => ({
  NexusConsumer: kafka.FakeNexusConsumer,
  TOPICS: {
    DEALS: 'nexus.crm.deals',
    LEADS: 'nexus.crm.leads',
    ACTIVITIES: 'nexus.crm.activities',
    INVOICES: 'nexus.finance.invoices',
    QUOTES: 'nexus.finance.quotes',
    CONTACTS: 'nexus.crm.contacts',
    ACCOUNTS: 'nexus.crm.accounts',
    NOTIFICATIONS: 'nexus.platform.notifications',
    WORKFLOWS: 'nexus.automation.workflows',
  },
}));

// eslint-disable-next-line import/first
import { startTriggerConsumer, handleEscalationEvent } from '../trigger.consumer.js';

interface TemplateRow {
  id: string;
  tenantId: string;
  trigger: string;
  isActive: boolean;
  triggerConditions: unknown;
  nodes: unknown;
  edges: unknown;
}

interface State {
  templates: TemplateRow[];
  executions: Array<Record<string, any>>;
  steps: Array<Record<string, any>>;
  runLog: Array<Record<string, any>>;
}

const TENANT = 'tenant_acme';

/** A minimal TRIGGER -> END workflow: one execution leaves a completed step. */
function template(overrides: Partial<TemplateRow> = {}): TemplateRow {
  return {
    id: 'wf_1',
    tenantId: TENANT,
    trigger: 'deal.created',
    isActive: true,
    triggerConditions: {},
    nodes: [
      { id: 'trigger', type: 'TRIGGER' },
      { id: 'end', type: 'END' },
    ],
    edges: [{ from: 'trigger', to: 'end' }],
    ...overrides,
  };
}

function createState(): State {
  return { templates: [template()], executions: [], steps: [], runLog: [] };
}

function createFakePrisma(state: State) {
  let executionSeq = 0;
  let stepSeq = 0;

  const prisma = {
    escalationRule: { findMany: async () => [] },
    workflowTemplate: {
      findMany: vi.fn(async ({ where }: any) =>
        state.templates.filter(
          (t) =>
            t.tenantId === where.tenantId &&
            t.trigger === where.trigger &&
            t.isActive === where.isActive
        )
      ),
      findFirst: vi.fn(async ({ where }: any) =>
        state.templates.find(
          (t) => t.id === where.id && t.tenantId === where.tenantId && t.isActive === where.isActive
        ) ?? null
      ),
    },
    workflowExecution: {
      create: vi.fn(async ({ data }: any) => {
        // The unique index the migration adds: one execution per
        // (workflowId, triggerEventId). NULL triggerEventId rows are not
        // constrained, exactly like Postgres.
        if (
          data.triggerEventId != null &&
          state.executions.some(
            (e) => e.workflowId === data.workflowId && e.triggerEventId === data.triggerEventId
          )
        ) {
          throw Object.assign(
            new Error('Unique constraint failed on the fields: (`workflowId`,`triggerEventId`)'),
            { code: 'P2002' }
          );
        }
        const row: Record<string, any> = {
          id: `exec_${++executionSeq}`,
          currentNodeId: null,
          completedAt: null,
          error: null,
          ...data,
        };
        state.executions.push(row);
        return row;
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        const row = state.executions.find((e) => e.id === where.id);
        if (!row) return null;
        return { ...row, workflow: state.templates.find((t) => t.id === row.workflowId) };
      }),
      findFirst: vi.fn(async ({ where }: any) => {
        const row = state.executions.find(
          (e) => e.id === where.id && (where.tenantId === undefined || e.tenantId === where.tenantId)
        );
        return row ?? null;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = state.executions.find((e) => e.id === where.id);
        if (!row) throw new Error(`No WorkflowExecution ${where.id}`);
        Object.assign(row, data);
        return row;
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    workflowStep: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `step_${++stepSeq}`, ...data };
        state.steps.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: any) =>
        [...state.steps]
          .reverse()
          .find((s) => s.executionId === where.executionId && (where.nodeId === undefined || s.nodeId === where.nodeId)) ?? null
      ),
      update: vi.fn(async ({ where, data }: any) => {
        const row = state.steps.find((s) => s.id === where.id);
        if (row) Object.assign(row, data);
        return row;
      }),
    },
    runLogEntry: {
      create: vi.fn(async ({ data }: any) => {
        state.runLog.push(data);
        return data;
      }),
      findMany: vi.fn(async () => []),
    },
  };

  return prisma as never;
}

function createProducer() {
  return {
    publish: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    isConnected: () => true,
  };
}

/**
 * Start the real consumer over `state` and return the transport stand-in, so a
 * test can deliver events. Calling this twice over the same `state` models a
 * process restart: a brand-new consumer with a cold in-process dedupe cache
 * against the same database.
 */
async function start(state: State) {
  const prisma = createFakePrisma(state);
  const producer = createProducer();
  await startTriggerConsumer(prisma, producer as never);
  const consumer = kafka.FakeNexusConsumer.instances.at(-1)!;
  return { prisma, producer, consumer };
}

/** The event as crm-service's direct publish shapes it (typed envelope). */
function dealCreated(eventId: string, dealId = 'deal_1') {
  return {
    type: 'deal.created',
    tenantId: TENANT,
    eventId,
    timestamp: '2026-12-10T05:00:00.000Z',
    payload: {
      id: dealId,
      dealId,
      ownerId: 'user_owner',
      accountId: 'acct_1',
      amount: 5000,
      currency: 'USD',
      pipelineId: 'pipe_1',
      stageId: 'stage_1',
    },
  };
}

describe('trigger consumer idempotency (defect 1)', () => {
  let state: State;

  beforeEach(() => {
    vi.spyOn(usageGuard, 'check').mockResolvedValue({ allowed: true, limit: 5, used: 1, replay: false, warning: false });
    state = createState();
    kafka.FakeNexusConsumer.instances.length = 0;
  });

  it('records a quota denial once and propagates infrastructure errors', async () => {
    const { consumer } = await start(state);
    const denied = Object.assign(new Error('quota'), { code: 'PLAN_LIMIT_REACHED' });
    vi.mocked(usageGuard.check).mockRejectedValueOnce(denied).mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(new Error('billing unavailable'));
    await consumer.deliver(dealCreated('quota'));
    await consumer.deliver(dealCreated('quota'));
    expect(state.executions).toHaveLength(1);
    expect(state.executions[0]).toMatchObject({ status: 'FAILED', triggerEventId: 'quota' });
    expect(state.steps).toHaveLength(0);
    await expect(consumer.deliver(dealCreated('outage'))).rejects.toThrow('billing unavailable');
  });

  it('runs each invoice correction and reversal exactly once', async () => {
    const { consumer } = await start(state);
    for (const type of ['invoice.credited', 'invoice.credit.reversed']) {
      expect(consumer.handlers.get(type)).toHaveLength(1);
      state.templates = [template({ trigger: type })];
      const event = { type, tenantId: TENANT, eventId: type + '-1', payload: { invoiceId: 'invoice-1' } };
      await consumer.deliver(event);
      await consumer.deliver(event);
    }
    expect(state.executions.map(e => e.triggerEventId)).toEqual(['invoice.credited-1', 'invoice.credit.reversed-1']);
  });

  it('starts exactly one execution when the same event is delivered twice', async () => {
    const { consumer } = await start(state);
    const event = dealCreated('evt_duplicate_1');

    await consumer.deliver(event);
    await consumer.deliver(event);

    expect(state.executions).toHaveLength(1);
    expect(state.executions[0].workflowId).toBe('wf_1');
    expect(state.executions[0].triggerEventId).toBe('evt_duplicate_1');
    expect(state.executions[0].status).toBe('COMPLETED');
    // The one execution ran its graph exactly once.
    expect(state.steps.filter((s) => s.executionId === state.executions[0].id)).toHaveLength(2);
  });

  it('still suppresses the duplicate after a restart (cold in-process cache)', async () => {
    const first = await start(state);
    const event = dealCreated('evt_duplicate_2');
    await first.consumer.deliver(event);
    expect(state.executions).toHaveLength(1);

    // New process: new consumer, empty idempotency store, same database.
    const second = await start(state);
    await second.consumer.deliver(event);

    expect(state.executions).toHaveLength(1);
    expect(state.steps).toHaveLength(2);
  });

  it('runs every distinct event, so a second real deal still triggers', async () => {
    const { consumer } = await start(state);

    await consumer.deliver(dealCreated('evt_a', 'deal_a'));
    await consumer.deliver(dealCreated('evt_b', 'deal_b'));

    expect(state.executions).toHaveLength(2);
    expect(state.executions.map((e) => e.triggerEventId).sort()).toEqual(['evt_a', 'evt_b']);
  });

  it('lets one event start one execution per matching workflow, and no more', async () => {
    state.templates = [
      template({ id: 'wf_1' }),
      template({ id: 'wf_2' }),
      template({ id: 'wf_other_trigger', trigger: 'deal.won' }),
    ];
    const { consumer } = await start(state);
    const event = dealCreated('evt_two_workflows');

    await consumer.deliver(event);
    await consumer.deliver(event);

    expect(state.executions).toHaveLength(2);
    expect(state.executions.map((e) => e.workflowId).sort()).toEqual(['wf_1', 'wf_2']);
  });

  it('applies the same guard to the custom-button workflow trigger', async () => {
    const { consumer } = await start(state);
    const event = {
      type: 'custom_button.workflow.trigger',
      tenantId: TENANT,
      eventId: 'evt_button_1',
      payload: { workflowId: 'wf_1' },
    };

    await consumer.deliver(event);
    await consumer.deliver(event);

    expect(state.executions).toHaveLength(1);
    expect(state.executions[0].triggerType).toBe('custom_button.workflow.trigger');
  });

  it('does not start an execution for an event whose conditions do not match', async () => {
    state.templates = [
      template({
        triggerConditions: { rules: [{ field: 'amount', operator: 'gt', value: 10_000 }] },
      }),
    ];
    const { consumer } = await start(state);

    await consumer.deliver(dealCreated('evt_no_match'));

    expect(state.executions).toHaveLength(0);
  });
});

it('starts one scoped escalation per matching record and resolves it when won', async () => {
  const rule = { id: 'tier', module: 'deal', criteria: [], createdBy: 'manager',
    tiers: [{ afterMinutes: 10, action: 'NOTIFY' }] };
  const escalationInstance = {
    findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue({ id: 'instance' }),
    create: vi.fn(), updateMany: vi.fn(),
  };
  const prisma = { escalationInstance,
    escalationRule: { findMany: vi.fn().mockResolvedValue([rule]), findFirst: vi.fn().mockResolvedValue(rule) }
  } as unknown as Parameters<typeof handleEscalationEvent>[0];
  const event = { tenantId: 'tenant1', type: 'deal.created', payload: { dealId: 'sale', ownerId: 'rep' } };
  await handleEscalationEvent(prisma, event);
  await handleEscalationEvent(prisma, event);
  expect(escalationInstance.create).toHaveBeenCalledTimes(1);
  expect(escalationInstance.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ tenantId: 'tenant1', recordId: 'sale', ruleId: 'tier',
      recordData: expect.objectContaining({ ownerId: 'rep' }) })
  }));
  await handleEscalationEvent(prisma, { ...event, type: 'deal.won' });
  expect(escalationInstance.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { tenantId: 'tenant1', module: 'deal', recordId: 'sale', status: 'ACTIVE' }
  }));
});
