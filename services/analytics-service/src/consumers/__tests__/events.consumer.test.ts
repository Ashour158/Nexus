import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Defect 2 (audit at 37a3505): the analytics consumer wrote
 * `deal_id: String(p.dealId ?? '')`, so the outbox copy of `deal.created` — whose
 * payload is the raw Deal row and therefore has `id`, not `dealId` — landed as a
 * row with an empty `deal_id`. Every report joined on deal_id then saw a phantom
 * deal and none of the real one.
 *
 * These tests drive the REAL handler that `startAnalyticsConsumer` registers and
 * assert on the rows it writes. Stood in for: the Kafka transport (no broker in
 * a unit test) and ClickHouse (the client stand-in records what was inserted);
 * the currency converter is stubbed so the test does not call finance-service.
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
    ACTIVITIES: 'nexus.crm.activities',
    QUOTES: 'nexus.finance.quotes',
    CONTACTS: 'nexus.crm.contacts',
    INVOICES: 'nexus.finance.invoices',
    PAYMENTS: 'nexus.finance.payments',
    CONTRACTS: 'nexus.finance.contracts',
    LEADS: 'nexus.crm.leads',
    ACCOUNTS: 'nexus.crm.accounts',
    COMMISSIONS: 'nexus.finance.commissions',
    ANALYTICS: 'nexus.analytics.events',
  },
}));

// The converter talks to finance-service over HTTP; conversion itself is not what
// these tests are about, so use fixed EUR/USD conversion and otherwise return the amount unchanged.
vi.mock('../../services/rates.service.js', () => ({
  ratesService: {
    getConverter: async () => (amount: number, currency: string) => ({ baseAmount: amount, baseCurrency: currency }),
    convertToBase: async (_tenantId: string, amount: number, currency: string) => ({
      baseAmount: currency === 'EUR' ? amount * 2 : amount,
      baseCurrency: currency === 'EUR' ? 'USD' : currency,
    }),
  },
}));

// eslint-disable-next-line import/first
import { startAnalyticsConsumer } from '../events.consumer.js';

const TENANT = 'tenant_acme';
const DEAL_ID = 'clx9deal0001abcdefghijklmn';

interface InsertCall {
  table: string;
  values: Array<Record<string, unknown>>;
}

function createClickHouse() {
  const inserts: InsertCall[] = [];
  const client = {
    insert: vi.fn(async (call: InsertCall) => {
      inserts.push(call);
      return { executed: true };
    }),
    query: vi.fn(async () => ({ json: async () => [] })),
  };
  return { client, inserts };
}

async function start() {
  const { client, inserts } = createClickHouse();
  await startAnalyticsConsumer(client as never);
  const consumer = kafka.FakeNexusConsumer.instances.at(-1)!;
  /** Rows written to one ClickHouse table, in insert order. */
  const rowsFor = (table: string) =>
    inserts.filter((i) => i.table === table).flatMap((i) => i.values);
  return { consumer, inserts, rowsFor };
}

/**
 * The outbox copy of `deal.created`: the raw Deal row, relayed by
 * outbox-relay. Has `id`, has no `dealId`, and Decimal amounts arrive as strings.
 */
function outboxDealCreated() {
  return {
    type: 'deal.created',
    tenantId: TENANT,
    eventId: 'f1d2c3b4-outbox-row-id',
    timestamp: '2026-12-10T05:00:00.000Z',
    payload: {
      id: DEAL_ID,
      tenantId: TENANT,
      ownerId: 'user_owner',
      accountId: 'acct_1',
      pipelineId: 'pipe_1',
      stageId: 'stage_1',
      name: 'Acme renewal',
      amount: '5000',
      currency: 'USD',
      probability: 40,
      forecastCategory: 'PIPELINE',
      source: 'crm-service',
    },
  };
}

/** The typed envelope published directly by crm-service's deals.service. */
function typedDealCreated() {
  return {
    type: 'deal.created',
    tenantId: TENANT,
    eventId: '9a8b7c6d-direct-envelope-id',
    timestamp: '2026-12-10T05:00:00.000Z',
    payload: {
      id: DEAL_ID,
      dealId: DEAL_ID,
      ownerId: 'user_owner',
      accountId: 'acct_1',
      amount: 5000,
      currency: 'USD',
      pipelineId: 'pipe_1',
      stageId: 'stage_1',
      probability: 40,
      forecastCategory: 'PIPELINE',
    },
  };
}

it('stores explicit quote state and recognizes a decision without an explicit status', async () => {
  const { consumer, rowsFor } = await start();
  const payload = { quoteId: 'q', accountId: 'a', dealId: 'd', total: 120, currency: 'USD' };
  await consumer.deliver({ type: 'quote.accepted', tenantId: TENANT, timestamp: '2026-12-11T01:00:00.000Z', payload });
  await consumer.deliver({ type: 'quote.created', tenantId: TENANT, timestamp: '2026-12-10T01:00:00.000Z',
    payload: { ...payload, status: 'PENDING_APPROVAL' } });
  expect(rowsFor('quote_events')).toMatchObject([
    { status: 'ACCEPTED', occurred_at: '2026-12-11 01:00:00.000' },
    { status: 'PENDING_APPROVAL', occurred_at: '2026-12-10 01:00:00.000' },
  ]);
});

it('keeps Finance snapshots replayable and separate from quote activity', async () => {
  const { consumer, rowsFor } = await start();
  const common = { type: 'reporting.quote_snapshot', source: 'finance-service', tenantId: TENANT };
  const row = { id: 'q', tenantId: TENANT, accountId: 'a', dealId: 'd', archived: false,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z',
    status: 'DRAFT', currency: 'EGP', total: '6460.000', writtenUs: 1796169600000002 };
  await consumer.deliver({ ...common, payload: row });
  await consumer.deliver({ ...common, payload: { ...row, status: 'PENDING_APPROVAL', total: '6800.000',
    writtenUs: row.writtenUs - 1 } });
  await consumer.deliver({ ...common, payload: row });
  const rows = rowsFor('quote_events');
  expect(rows).toHaveLength(3);
  expect(rows[0]).toEqual(rows[2]);
  expect(rows[0]).toMatchObject({ ledger_ms: Date.parse(row.updatedAt), ledger_us: row.writtenUs,
    event_type: 'quote.snapshot', status: 'DRAFT', total: '6460.000', base_amount: 6460,
    tenant_id: TENANT, quote_id: 'q', occurred_at: '2026-12-01 00:00:00.000' });
  expect(rows[1]).toMatchObject({ ledger_ms: Date.parse(row.updatedAt), ledger_us: row.writtenUs - 1,
    status: 'PENDING_APPROVAL', total: '6800.000' });
  expect(rowsFor('quotes_summary')).toHaveLength(0);
  await consumer.deliver({ ...common, payload: { ...row, archived: true, writtenUs: row.writtenUs + 1 } });
  expect(rowsFor('quote_events').at(-1)?.event_type).toBe('quote.archived_snapshot');
  await expect(consumer.deliver({ ...common, payload: { ...row, tenantId: 'other' } })).rejects.toThrow();
  await expect(consumer.deliver({ ...common, source: 'other', payload: row })).rejects.toThrow();
  await expect(consumer.deliver({ ...common, payload: { ...row, total: '6340.0001' } })).rejects.toThrow();
  expect(rowsFor('quote_events')).toHaveLength(4);
});

describe('lead lifecycle projection', () => {
  const envelope = { tenantId: TENANT, timestamp: '2026-12-11T01:00:00.000Z' };

  it('recognizes legacy conversions and keeps source and owner distinct from contact and producer fields', async () => {
    const { consumer, rowsFor } = await start();
    const conversion = { ...envelope, type: 'lead.converted', source: 'crm-service' };
    const links = { leadId: 'l', ownerId: 'o', accountId: 'a', contactId: 'c' };
    await consumer.deliver({ ...conversion, payload: links });
    await consumer.deliver({ ...conversion, payload: { ...links, source: 'EVENT', status: 'CONVERTED' } });
    expect(rowsFor('lead_events')).toMatchObject([
      { tenant_id: TENANT, lead_id: 'l', status: 'CONVERTED', owner_id: 'o', source: '' },
      { tenant_id: TENANT, lead_id: 'l', status: 'CONVERTED', owner_id: 'o', source: 'EVENT' },
    ]);
  });

  it('retains corrections and handles sparse lifecycle events without guessing missing attributes', async () => {
    const { consumer, rowsFor } = await start();
    for (const type of ['lead.updated', 'lead.qualified', 'lead.unqualified', 'lead.archived', 'lead.restored']) {
      const payload = type === 'lead.updated' ? { id: 'l', source: 'EVENT', ownerId: 'o', to: 'WORKING' } : { leadId: 'l' };
      await consumer.deliver({ ...envelope, type, payload });
    }
    for (const module of ['contact', 'lead']) {
      await consumer.deliver({ ...envelope, type: 'record.reassigned', payload: { module, recordId: 'l', newOwnerId: 'new' } });
    }
    expect(rowsFor('lead_events')).toMatchObject([
      { lead_id: 'l', status: 'WORKING', source: 'EVENT', owner_id: 'o' },
      { status: 'QUALIFIED' },
      { status: 'UNQUALIFIED' },
      { event_type: 'lead.archived', status: '' },
      { event_type: 'lead.restored', status: '' },
      { lead_id: 'l', owner_id: 'new', status: '', source: '' },
    ]);
  });
});

describe('analytics deal.created deal_id (defect 2)', () => {
  beforeEach(() => {
    kafka.FakeNexusConsumer.instances.length = 0;
  });

  it('writes one deal_events row with the real deal id for the outbox copy', async () => {
    const { consumer, rowsFor } = await start();

    await consumer.deliver(outboxDealCreated());

    const rows = rowsFor('deal_events');
    expect(rows).toHaveLength(1);
    expect(rows[0].deal_id).toBe(DEAL_ID);
    expect(rows[0].owner_id).toBe('user_owner');
    expect(rows[0].account_id).toBe('acct_1');
    expect(rows[0].amount).toBe(5000);
    // The failure the audit found: a phantom row with no deal attached.
    expect(rows.filter((r) => r.deal_id === '')).toHaveLength(0);
  });

  it('still resolves the id from the typed envelope', async () => {
    const { consumer, rowsFor } = await start();

    await consumer.deliver(typedDealCreated());

    const rows = rowsFor('deal_events');
    expect(rows).toHaveLength(1);
    expect(rows[0].deal_id).toBe(DEAL_ID);
  });

  it('refuses an event with no deal id instead of writing a phantom row', async () => {
    const { consumer, rowsFor } = await start();
    const malformed = {
      ...outboxDealCreated(),
      payload: { ownerId: 'user_owner', amount: 5000, currency: 'USD' },
    };

    await expect(consumer.deliver(malformed)).rejects.toThrow(/no deal id/);

    expect(rowsFor('deal_events')).toHaveLength(0);
  });

  it('resolves the id for the other deal_events writers too', async () => {
    const { consumer, rowsFor } = await start();
    const won = {
      ...outboxDealCreated(),
      type: 'deal.won',
      eventId: 'won-from-raw-row',
      payload: { id: DEAL_ID, ownerId: 'user_owner', accountId: 'acct_1', amount: '5000', currency: 'USD' },
    };

    await consumer.deliver(won);

    const rows = rowsFor('deal_events');
    expect(rows).toHaveLength(1);
    expect(rows[0].deal_id).toBe(DEAL_ID);
    expect(rows[0].event_type).toBe('deal.won');
  });

  it('projects edits and every visibility transition exactly once, including a cleared date and explicit zero', async () => {
    const { consumer, rowsFor } = await start();
    const event = outboxDealCreated();
    const changes = ['deal.updated', 'deal.archived', 'deal.restored', 'deal.deleted'];
    for (const type of changes) {
      await consumer.deliver({
        ...event, type,
        payload: {
          ...event.payload, amount: '0', stageProbability: 0, probability: 85,
          expectedCloseDate: null, dealVersion: 5, status: 'DORMANT',
        },
      });
    }

    const rows = rowsFor('deal_events');
    expect(rows.map(row => row.event_type)).toEqual(changes);
    expect(rows[0]).toMatchObject({
      deal_id: DEAL_ID, deal_version: 5, tenant_id: TENANT, status: 'DORMANT',
      amount: 0, amount_set: 1, base_amount: 0, base_currency: 'USD',
      probability: 0, probability_set: 1,
      expected_close_date: '', expected_close_date_set: 1,
    });
  });

  it('keeps missing snapshot fields distinct from zeros and clears', async () => {
    const { consumer, rowsFor } = await start();
    await consumer.deliver({
      ...outboxDealCreated(), type: 'deal.updated',
      payload: { id: DEAL_ID, version: 9, ownerId: 'new-owner' },
    });
    expect(rowsFor('deal_events')[0]).toMatchObject({
      deal_version: 9, amount_set: 0, probability_set: 0, expected_close_date_set: 0,
    });
  });

  it('converts the stage summary without adding a second amount to deal events', async () => {
    const { consumer, rowsFor } = await start();
    await consumer.deliver({
      ...outboxDealCreated(), type: 'deal.stage_changed',
      payload: {
        id: DEAL_ID, newStageId: 'review', amount: 100, currency: 'EUR',
        stageProbability: 20, probability: 90,
      },
    });
    expect(rowsFor('deal_events')[0]).toMatchObject({
      stage_id: 'review', probability: 20, amount: 0, base_amount: 0, base_currency: 'USD',
    });
    expect(rowsFor('deals_summary')[0]).toMatchObject({
      stage_id: 'review', base_total_amount: 200, base_weighted_amount: 40, base_currency: 'USD',
    });
  });

  it('records explicit 0% probability_set and normalized expected_close_date on deal.stage_changed', async () => {
    const { consumer, rowsFor } = await start();
    await consumer.deliver({
      type: 'deal.stage_changed',
      tenantId: TENANT,
      eventId: 'stage-zero-prob',
      timestamp: '2026-12-20T10:00:00.000Z',
      payload: {
        dealId: DEAL_ID,
        ownerId: 'user_owner',
        accountId: 'acct_1',
        pipelineId: 'pipe_1',
        stageId: 'stage_zero',
        currency: 'USD',
        probability: 0,
        expectedCloseDate: '2027-03-15T00:00:00.000Z',
        forecastCategory: 'PIPELINE',
      },
    });

    const rows = rowsFor('deal_events');
    expect(rows).toHaveLength(1);
    expect(rows[0].probability).toBe(0);
    expect(rows[0].probability_set).toBe(1);
    expect(rows[0].expected_close_date).toBe('2027-03-15');
  });

  it('writes deal.reopened with zero amount and restores open forecast metadata', async () => {
    const { consumer, rowsFor } = await start();
    await consumer.deliver({
      type: 'deal.reopened',
      tenantId: TENANT,
      eventId: 'reopen-1',
      timestamp: '2026-12-20T12:00:00.000Z',
      payload: {
        dealId: DEAL_ID,
        ownerId: 'user_owner',
        accountId: 'acct_1',
        pipelineId: 'pipe_1',
        stageId: 'stage_negotiation',
        currency: 'USD',
        probability: 60,
        expectedCloseDate: '2027-05-01T00:00:00.000Z',
        forecastCategory: 'BEST_CASE',
      },
    });

    const rows = rowsFor('deal_events');
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('deal.reopened');
    expect(rows[0].amount).toBe(0);
    expect(rows[0].probability).toBe(60);
    expect(rows[0].probability_set).toBe(1);
    expect(rows[0].forecast_category).toBe('BEST_CASE');
    expect(rows[0].expected_close_date).toBe('2027-05-01');
  });
});



describe('order and contact source registers', () => {
  const revision = { tenantId: TENANT, id: 'r1', accountId: 'a1', createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z', writtenUs: 1796169600000002 };

  it('keeps order links, currency and state, and refuses to invent partial notice values', async () => {
    const { consumer, rowsFor } = await start();
    const event = { source: 'finance-service', tenantId: TENANT, timestamp: revision.updatedAt };
    const order = { orderId: 'o1', accountId: 'a1', dealId: 'd1', quoteId: 'q1', currency: 'KWD', total: '1.234' };
    await consumer.deliver({ ...event, type: 'quote.converted_to_order', payload: { ...order } });
    await consumer.deliver({ ...event, type: 'order.updated', payload: { orderId: 'o1', paymentScheduleId: 's1' } });
    await consumer.deliver({ ...event, type: 'order.fulfillment.progressed', payload: { ...order, status: 'FULFILLING' } });
    await consumer.deliver({ ...event, type: 'order.cancelled', payload: { ...order, status: 'CANCELLED' } });
    const rows = rowsFor('order_events');
    expect(rows.map(row => row.status)).toEqual(['CONFIRMED', 'FULFILLING', 'CANCELLED']);
    for (const row of rows) expect(row).toMatchObject({ order_id: 'o1', deal_id: 'd1', quote_id: 'q1',
      currency: 'KWD', total: '1.234' });
    const payload = { ...revision, ...order, id: 'o1', status: 'CANCELLED' };
    await consumer.deliver({ ...event, type: 'reporting.order_snapshot', payload });
    expect(rowsFor('order_events').at(-1)).toMatchObject({ status: 'CANCELLED', ledger_us: revision.writtenUs });
    await expect(consumer.deliver({ ...event, type: 'reporting.order_snapshot',
      payload: { ...payload, tenantId: 'other' } })).rejects.toThrow();
  });

  it('keeps separate contact identities, transfers, deletes and restores without inserting count deltas', async () => {
    const { consumer, rowsFor } = await start();
    const event = { source: 'crm-service', type: 'reporting.contact_snapshot', tenantId: TENANT };
    const row = { ...revision, ownerId: 'u1', deletedAt: null, isActive: true };
    for (const [i, change] of [{}, { id: 'r2' }, { accountId: 'a2' }, { deletedAt: revision.updatedAt },
      { ownerId: 'u2', isActive: false }].entries()) {
      await consumer.deliver({ ...event, payload: { ...row, ...change, writtenUs: row.writtenUs + i } });
    }
    expect(rowsFor('contact_events').map(r => [r.contact_id, r.account_id, r.owner_id, r.event_type])).toEqual([
      ['r1', 'a1', 'u1', 'contact.active_snapshot'], ['r2', 'a1', 'u1', 'contact.active_snapshot'],
      ['r1', 'a2', 'u1', 'contact.active_snapshot'], ['r1', 'a1', 'u1', 'contact.deleted_snapshot'],
      ['r1', 'a1', 'u2', 'contact.inactive_snapshot'],
    ]);
    expect(rowsFor('contacts_summary')).toHaveLength(0);
    await expect(consumer.deliver({ ...event, source: 'other', payload: row })).rejects.toThrow();
  });
});
