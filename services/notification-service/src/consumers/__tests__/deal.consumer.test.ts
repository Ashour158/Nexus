import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Defect 3 (audit at 37a3505): the deal consumer handled assigned, won, lost,
 * stage_changed, rotten and at_risk — and nothing else. Creating a deal, the most
 * frequent thing that happens in the CRM, notified nobody.
 *
 * These tests drive the REAL handler that `startDealConsumer` registers, against
 * the REAL in-app channel and the REAL preferences service, and assert on the
 * notification rows they write. Stood in for: the Kafka transport (no broker in a
 * unit test) and the database (an in-memory Prisma stand-in that enforces the
 * same `[tenantId, dedupKey]` unique index the schema declares, including P2002).
 * The email/SMS/push/WhatsApp providers are stand-ins that record what they were
 * asked to send.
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
  TOPICS: { DEALS: 'nexus.crm.deals', NOTIFICATIONS: 'nexus.platform.notifications' },
  NexusProducer: class {},
}));

// The in-app channel imports the tenant ALS from ../prisma.js. That module builds
// a real Prisma client at call time; this test supplies its own store, so the
// stand-in only has to provide a working `run`.
vi.mock('../../prisma.js', () => ({
  tenantAls: {
    run: <T>(_store: { tenantId: string }, fn: () => T): T => fn(),
  },
  createNotificationPrisma: vi.fn(),
}));

// eslint-disable-next-line import/first
import { createInAppChannel } from '../../channels/in-app.channel.js';
// eslint-disable-next-line import/first
import { createPreferencesService } from '../../services/preferences.service.js';
// eslint-disable-next-line import/first
import { startDealConsumer } from '../deal.consumer.js';

const TENANT = 'tenant_acme';
const OWNER = 'user_owner';
const DEAL_ID = 'clx9deal0001abcdefghijklmn';

interface State {
  notifications: Array<Record<string, any>>;
  preferences: Array<{ tenantId: string; userId: string; channel: string; enabled: boolean }>;
}

function createState(): State {
  return { notifications: [], preferences: [] };
}

function createFakePrisma(state: State) {
  let seq = 0;
  return {
    notification: {
      findFirst: vi.fn(async ({ where }: any) =>
        state.notifications.find(
          (n) => n.tenantId === where.tenantId && n.dedupKey === where.dedupKey
        ) ?? null
      ),
      create: vi.fn(async ({ data, select }: any) => {
        // @@unique([tenantId, dedupKey]) — the index that makes the in-app write
        // idempotent.
        if (
          data.dedupKey != null &&
          state.notifications.some(
            (n) => n.tenantId === data.tenantId && n.dedupKey === data.dedupKey
          )
        ) {
          throw Object.assign(
            new Error('Unique constraint failed on the fields: (`tenantId`,`dedupKey`)'),
            { code: 'P2002' }
          );
        }
        const row = { id: `notif_${++seq}`, isRead: false, createdAt: new Date(), ...data };
        state.notifications.push(row);
        return select ? { id: row.id } : row;
      }),
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => state.notifications),
    },
    notificationPreference: {
      findMany: vi.fn(async ({ where }: any) =>
        state.preferences.filter(
          (p) => p.tenantId === where.tenantId && p.userId === where.userId
        )
      ),
    },
  } as never;
}

/** Build the consumer's real dependencies over `state`. */
async function start(state: State) {
  const prisma = createFakePrisma(state);
  const email = { send: vi.fn(async () => undefined) };
  const sms = { send: vi.fn(async () => undefined) };
  const push = { send: vi.fn(async () => undefined) };
  const whatsapp = { send: vi.fn(async () => undefined), isConfigured: () => false };
  const lookupOwner = vi.fn(async () => ({ email: 'owner@example.com', name: 'Deal Owner' }));

  await startDealConsumer({
    inApp: createInAppChannel(prisma),
    email: email as never,
    sms: sms as never,
    push: push as never,
    whatsapp: whatsapp as never,
    prefs: createPreferencesService(prisma),
    lookupOwner,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });

  const consumer = kafka.FakeNexusConsumer.instances.at(-1)!;
  return { consumer, email, sms, push };
}

/** The outbox copy: the raw Deal row, with `id` and no `dealId`. */
function outboxDealCreated(eventId = 'outbox-row-id-1') {
  return {
    type: 'deal.created',
    tenantId: TENANT,
    eventId,
    timestamp: '2026-12-10T05:00:00.000Z',
    payload: {
      id: DEAL_ID,
      tenantId: TENANT,
      ownerId: OWNER,
      accountId: 'acct_1',
      name: 'Acme renewal',
      amount: '5000',
      currency: 'USD',
      source: 'crm-service',
    },
  };
}

/** The typed envelope published directly by crm-service's deals.service. */
function typedDealCreated(eventId = 'direct-envelope-id-1') {
  return {
    type: 'deal.created',
    tenantId: TENANT,
    eventId,
    timestamp: '2026-12-10T05:00:00.000Z',
    payload: {
      id: DEAL_ID,
      dealId: DEAL_ID,
      ownerId: OWNER,
      accountId: 'acct_1',
      name: 'Acme renewal',
      amount: 5000,
      currency: 'USD',
    },
  };
}

describe('deal.created notification (defect 3)', () => {
  let state: State;

  beforeEach(() => {
    state = createState();
    kafka.FakeNexusConsumer.instances.length = 0;
  });

  it('writes exactly one notification row for a created deal', async () => {
    const { consumer, email } = await start(state);

    await consumer.deliver(outboxDealCreated());

    expect(state.notifications).toHaveLength(1);
    const row = state.notifications[0];
    expect(row.type).toBe('DEAL_CREATED');
    expect(row.tenantId).toBe(TENANT);
    expect(row.userId).toBe(OWNER);
    expect(row.entityType).toBe('deal');
    expect(row.entityId).toBe(DEAL_ID);
    expect(row.title).toBe('New deal created');
    expect(row.body).toContain('Acme renewal');
    expect(JSON.stringify(row)).not.toContain('5000');
    expect(row.actionUrl).toBe(`/deals/${DEAL_ID}`);
    expect(row.dedupKey).toBe(`deal.created:${DEAL_ID}:${OWNER}`);
    // The owner is reachable by email and has not opted out of it.
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('notifies once when the direct publish and the outbox copy both arrive', async () => {
    const { consumer } = await start(state);

    // One deal creation, two events with different eventIds and shapes.
    await consumer.deliver(typedDealCreated('direct-envelope-id-1'));
    await consumer.deliver(outboxDealCreated('outbox-row-id-1'));

    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0].entityId).toBe(DEAL_ID);
  });

  it('notifies once when the same event is redelivered', async () => {
    const { consumer } = await start(state);
    const event = outboxDealCreated('outbox-row-id-2');

    await consumer.deliver(event);
    await consumer.deliver(event);

    expect(state.notifications).toHaveLength(1);
  });

  it('sends nothing when the owner has turned the inbox off', async () => {
    state.preferences.push({ tenantId: TENANT, userId: OWNER, channel: 'IN_APP', enabled: false });
    const { consumer, email, sms, push } = await start(state);

    await consumer.deliver(outboxDealCreated());

    expect(state.notifications).toHaveLength(0);
    expect(email.send).not.toHaveBeenCalled();
    expect(sms.send).not.toHaveBeenCalled();
    expect(push.send).not.toHaveBeenCalled();
  });

  it('still writes the inbox row when only an external channel is off', async () => {
    state.preferences.push({ tenantId: TENANT, userId: OWNER, channel: 'EMAIL', enabled: false });
    const { consumer, email } = await start(state);

    await consumer.deliver(outboxDealCreated());

    expect(state.notifications).toHaveLength(1);
    expect(email.send).not.toHaveBeenCalled();
  });

  it('keeps notifying the other deal events when the inbox is muted', async () => {
    state.preferences.push({ tenantId: TENANT, userId: OWNER, channel: 'IN_APP', enabled: false });
    const { consumer } = await start(state);

    await consumer.deliver({
      type: 'deal.won',
      tenantId: TENANT,
      eventId: 'won-event-1',
      payload: { dealId: DEAL_ID, ownerId: OWNER, amount: 5000, currency: 'USD' },
    });

    // The created-only mute is scoped: a won deal still lands in the inbox.
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0].type).toBe('deal.won');
    expect(JSON.stringify(state.notifications[0])).not.toContain('5000');
  });

  it('drops a created event that names no deal or no owner', async () => {
    const { consumer } = await start(state);

    await consumer.deliver({ ...outboxDealCreated(), payload: { ownerId: OWNER } });
    await consumer.deliver({ ...outboxDealCreated(), payload: { id: DEAL_ID } });

    expect(state.notifications).toHaveLength(0);
  });
});
