import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createFieldCrypto } from '../lib/crypto.js';
import {
  createWebhooksService,
  WEBHOOK_CLAIM_LEASE_MS,
  WEBHOOK_MAX_ATTEMPTS,
} from '../services/webhooks.service.js';

/**
 * Webhook delivery semantics, against an in-memory database that implements the
 * conditional-update behaviour Postgres would.
 *
 * The properties under test are the ones that decide whether a customer's
 * endpoint sees every event exactly once:
 *   - a Kafka redelivery does not become a second POST,
 *   - two workers never deliver the same row,
 *   - a worker that dies mid-send does not swallow the event,
 *   - a permanent rejection is not retried five times,
 *   - a transient failure is retried until the budget runs out.
 */

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn().mockResolvedValue({ address: '93.184.216.34', family: 4 }),
}));

const KEY = '12345678901234567890123456789012';
const crypto = createFieldCrypto(KEY);
// The drain runs inside one tenant's scope, so every call here names the tenant its
// rows belong to. An unbound call is asserted to do nothing in
// webhooks.service.test.ts; these cases are about what happens inside a tenant.
const TENANT = 'tenant_1';
const SECRET = 'b'.repeat(64);
const ENC_SECRET = crypto.encrypt(SECRET);

interface Row {
  id: string;
  subscriptionId: string;
  tenantId: string;
  eventType: string;
  payload: unknown;
  idempotencyKey: string;
  status: string;
  httpStatus: number | null;
  responseBody: string | null;
  attemptCount: number;
  nextRetryAt: Date | null;
  deliveredAt: Date | null;
  createdAt: Date;
  lockedAt: Date | null;
  lockedUntil: Date | null;
  lockedBy: string | null;
}

interface Sub {
  id: string;
  tenantId: string;
  name: string;
  targetUrl: string;
  secret: string;
  events: string[];
  isActive: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

type Where = Record<string, unknown>;

function valueMatches(actual: unknown, condition: unknown): boolean {
  if (condition === null) return actual === null || actual === undefined;
  if (condition instanceof Date) return actual instanceof Date && actual.getTime() === condition.getTime();
  if (condition && typeof condition === 'object') {
    const cond = condition as Record<string, unknown>;
    if ('in' in cond) return (cond.in as unknown[]).includes(actual);
    if ('lte' in cond) {
      return (
        actual instanceof Date &&
        cond.lte instanceof Date &&
        actual.getTime() <= cond.lte.getTime()
      );
    }
    if ('has' in cond) return Array.isArray(actual) && actual.includes(cond.has);
    if ('increment' in cond) return true; // handled by the writer, not the matcher
  }
  return actual === condition;
}

function matches(row: Record<string, unknown>, where: Where): boolean {
  for (const [key, condition] of Object.entries(where)) {
    if (key === 'AND') {
      if (!(condition as Where[]).every((w) => matches(row, w))) return false;
      continue;
    }
    if (key === 'OR') {
      if (!(condition as Where[]).some((w) => matches(row, w))) return false;
      continue;
    }
    if (!valueMatches(row[key], condition)) return false;
  }
  return true;
}

function makeDb(subs: Sub[]) {
  const deliveries: Row[] = [];
  let sequence = 0;

  const apply = (row: Row, data: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === 'object' && 'increment' in (value as object)) {
        (row as unknown as Record<string, number>)[key] += (value as { increment: number }).increment;
      } else {
        (row as unknown as Record<string, unknown>)[key] = value;
      }
    }
  };

  const db = {
    deliveries,
    raw: {
      webhookSubscription: {
        findMany: vi.fn(async ({ where }: { where: Where }) =>
          subs.filter((sub) => matches(sub as unknown as Record<string, unknown>, where))
        ),
        findFirst: vi.fn(async ({ where }: { where: Where }) =>
          subs.find((sub) => matches(sub as unknown as Record<string, unknown>, where)) ?? null
        ),
      },
      webhookDelivery: {
        createMany: vi.fn(
          async ({ data, skipDuplicates }: { data: Record<string, unknown>[]; skipDuplicates?: boolean }) => {
            let created = 0;
            for (const entry of data) {
              const duplicate = deliveries.some(
                (row) =>
                  row.subscriptionId === entry.subscriptionId &&
                  row.idempotencyKey === entry.idempotencyKey
              );
              if (duplicate && skipDuplicates) continue;
              sequence += 1;
              deliveries.push({
                id: 'd' + sequence,
                subscriptionId: String(entry.subscriptionId),
                tenantId: String(entry.tenantId),
                eventType: String(entry.eventType),
                payload: entry.payload,
                idempotencyKey: String(entry.idempotencyKey),
                status: String(entry.status ?? 'PENDING'),
                httpStatus: null,
                responseBody: null,
                attemptCount: 0,
                nextRetryAt: null,
                deliveredAt: null,
                createdAt: new Date(2026, 11, 10, 0, 0, sequence),
                lockedAt: null,
                lockedUntil: null,
                lockedBy: null,
              });
              created += 1;
            }
            return { count: created };
          }
        ),
        findMany: vi.fn(async ({ where, take }: { where: Where; take?: number }) => {
          const found = deliveries.filter((row) => matches(row as unknown as Record<string, unknown>, where));
          return (take ? found.slice(0, take) : found).map((row) => ({ ...row }));
        }),
        updateMany: vi.fn(async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
          const found = deliveries.filter((row) => matches(row as unknown as Record<string, unknown>, where));
          for (const row of found) apply(row, data);
          return { count: found.length };
        }),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const row = deliveries.find((candidate) => candidate.id === where.id);
          if (!row) return null;
          const sub = subs.find((candidate) => candidate.id === row.subscriptionId);
          return { ...row, subscription: sub ? { ...sub } : null };
        }),
        findFirst: vi.fn(async ({ where }: { where: Where }) => {
          const row = deliveries.find((candidate) => matches(candidate as unknown as Record<string, unknown>, where));
          if (!row) return null;
          const sub = subs.find((candidate) => candidate.id === row.subscriptionId);
          return { ...row, subscription: sub ? { ...sub } : null };
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = deliveries.find((candidate) => candidate.id === where.id);
          if (!row) throw new Error('row not found');
          apply(row, data);
          return { ...row };
        }),
      },
    },
  };
  return db;
}

function sub(overrides: Partial<Sub> = {}): Sub {
  return {
    id: 'sub_1',
    tenantId: 'tenant_1',
    name: 'ERP sync',
    targetUrl: 'https://erp.example.test/hooks/nexus',
    secret: ENC_SECRET,
    events: ['quote.created'],
    isActive: true,
    version: 1,
    createdAt: new Date(2026, 11, 1),
    updatedAt: new Date(2026, 11, 1),
    ...overrides,
  };
}

function event(eventId: string, type = 'quote.created') {
  return {
    eventId,
    type,
    tenantId: 'tenant_1',
    timestamp: '2026-12-10T00:00:00.000Z',
    version: 1,
    source: 'finance-service',
    payload: { quoteId: 'q1' },
  } as never;
}

let clock = new Date('2026-12-10T10:00:00Z');

beforeEach(() => {
  clock = new Date('2026-12-10T10:00:00Z');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function serviceWith(db: ReturnType<typeof makeDb>, workerId = 'worker-a') {
  return createWebhooksService({
    // The scoped client is what the drain reads and writes with; against an in-memory
    // store both names point at the same rows, and which client is which is the
    // isolation suite's job against a real database.
    prisma: db.raw as never,
    raw: db.raw as never,
    crypto,
    now: () => clock,
    random: () => 0,
    workerId,
  });
}

describe('fan-out is exactly once per (subscription, event)', () => {
  it('creates one delivery per subscriber', async () => {
    const db = makeDb([sub(), sub({ id: 'sub_2', events: ['quote.created'] })]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    expect(db.deliveries).toHaveLength(2);
    expect(db.deliveries.map((row) => row.idempotencyKey)).toEqual([
      'sub_1:evt_1',
      'sub_2:evt_1',
    ]);
  });

  it('ignores a Kafka redelivery of the same event', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    expect(db.deliveries).toHaveLength(1);
  });

  it('does nothing when no subscription matches the event type', async () => {
    const db = makeDb([sub({ events: ['deal.won'] })]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    expect(db.deliveries).toHaveLength(0);
  });
});

describe('delivery', () => {
  it('delivers, stamps the attempt, and clears the lease', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue('ok'),
    });
    vi.stubGlobal('fetch', fetchMock);

    const processed = await webhooks.processDeliveryQueue(10, TENANT);
    expect(processed).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as { headers: Record<string, string>; body: string };
    expect(init.headers['X-Nexus-Delivery']).toBe('d1');
    expect(init.headers['X-Nexus-Idempotency-Key']).toBe('sub_1:evt_1');
    expect(init.headers['X-Nexus-Attempt']).toBe('1');

    const row = db.deliveries[0]!;
    expect(row.status).toBe('DELIVERED');
    expect(row.attemptCount).toBe(1);
    expect(row.lockedUntil).toBeNull();
    expect(row.lockedBy).toBeNull();
    expect(row.deliveredAt).toEqual(clock);
  });

  it('does not deliver the same row twice across concurrent workers', async () => {
    const db = makeDb([sub()]);
    const enqueuer = serviceWith(db);
    await enqueuer.enqueueFromDomainEvent(event('evt_1'));

    const fetchMock = vi.fn().mockImplementation(async () => {
      // Give the other worker a chance to try to claim the same row.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { ok: true, status: 200, text: async () => 'ok' };
    });
    vi.stubGlobal('fetch', fetchMock);

    const workerA = serviceWith(db, 'worker-a');
    const workerB = serviceWith(db, 'worker-b');
    await Promise.all([workerA.processDeliveryQueue(10, TENANT), workerB.processDeliveryQueue(10, TENANT)]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.deliveries[0]!.status).toBe('DELIVERED');
  });

  it('recovers a delivery whose worker died mid-send', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));

    // Simulate a worker that claimed the row and never came back.
    const dead = new Date(clock.getTime() - WEBHOOK_CLAIM_LEASE_MS - 1000);
    Object.assign(db.deliveries[0]!, {
      status: 'PENDING',
      attemptCount: 1,
      lockedAt: dead,
      lockedUntil: dead,
      lockedBy: 'worker-that-died',
    });

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' });
    vi.stubGlobal('fetch', fetchMock);

    const processed = await webhooks.processDeliveryQueue(10, TENANT);
    expect(processed).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.deliveries[0]!.status).toBe('DELIVERED');
    expect(db.deliveries[0]!.attemptCount).toBe(2);
  });

  it('leaves a row alone while another worker still holds a live lease', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    Object.assign(db.deliveries[0]!, {
      lockedAt: clock,
      lockedUntil: new Date(clock.getTime() + 30_000),
      lockedBy: 'worker-a',
    });

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const processed = await webhooks.processDeliveryQueue(10, TENANT);
    expect(processed).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('retry policy', () => {
  it('retries a 500 with exponential backoff and delivers on the next pass', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));

    const failing = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' });
    vi.stubGlobal('fetch', failing);

    await webhooks.processDeliveryQueue(10, TENANT);
    const row = db.deliveries[0]!;
    expect(row.status).toBe('RETRYING');
    expect(row.httpStatus).toBe(500);
    expect(row.nextRetryAt!.getTime()).toBe(clock.getTime() + 1000);
    expect(row.lockedUntil).toBeNull();

    // Still inside the backoff window: the queue must not pick it up.
    expect(await webhooks.processDeliveryQueue(10, TENANT)).toBe(0);

    clock = new Date(clock.getTime() + 1000);
    const ok = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' });
    vi.stubGlobal('fetch', ok);
    expect(await webhooks.processDeliveryQueue(10, TENANT)).toBe(1);
    expect(db.deliveries[0]!.status).toBe('DELIVERED');
    expect(db.deliveries[0]!.attemptCount).toBe(2);
  });

  it('treats a 400 as permanent instead of burning the retry budget', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));

    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => 'bad payload',
    });
    vi.stubGlobal('fetch', fetchMock);

    await webhooks.processDeliveryQueue(10, TENANT);
    const row = db.deliveries[0]!;
    expect(row.status).toBe('DEAD');
    expect(row.nextRetryAt).toBeNull();
    expect(row.responseBody).toContain('bad payload');

    // No further attempts.
    expect(await webhooks.processDeliveryQueue(10, TENANT)).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a 429 (rate limited) rather than giving up', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 429, text: async () => 'slow down' })
    );
    await webhooks.processDeliveryQueue(10, TENANT);
    expect(db.deliveries[0]!.status).toBe('RETRYING');
  });

  it('parks the delivery as DEAD once the budget is spent, keeping the last error', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 503, text: async () => 'unavailable' })
    );

    for (let attempt = 0; attempt < WEBHOOK_MAX_ATTEMPTS; attempt += 1) {
      await webhooks.processDeliveryQueue(10, TENANT);
      clock = new Date(clock.getTime() + 120_000);
    }

    const row = db.deliveries[0]!;
    expect(row.status).toBe('DEAD');
    expect(row.attemptCount).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(row.responseBody).toContain('unavailable');
    expect(row.nextRetryAt).toBeNull();
  });

  it('records a network failure as attempt 0-status and retries it', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    await webhooks.processDeliveryQueue(10, TENANT);
    const row = db.deliveries[0]!;
    expect(row.status).toBe('RETRYING');
    expect(row.responseBody).toBe('ECONNREFUSED');
    expect(row.httpStatus).toBeNull();
  });
});

it('keeps later deliveries behind retries and preserves the event key across replicas', async () => {
  const db = makeDb([sub()]);
  const workers = [serviceWith(db),serviceWith(db,'worker-b')];
  await workers[0]!.enqueueFromDomainEvent(event('old'));
  await workers[0]!.enqueueFromDomainEvent(event('new'));
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get('X-Nexus-Idempotency-Key')!);
    return new Response('ok',{status:sent.length===1 ? 503 : 200});
  });
  const drain = () => Promise.all(workers.map(worker => worker.processDeliveryQueue(10,TENANT)));
  await drain();
  await drain();
  expect(sent).toHaveLength(1);
  clock = new Date(clock.getTime()+1001);
  await drain();
  await drain();
  expect(sent).toEqual([db.deliveries[0]!.idempotencyKey,db.deliveries[0]!.idempotencyKey,db.deliveries[1]!.idempotencyKey]);
});

describe('replay', () => {
  it('resets a DEAD delivery and clears its lease so it can be sent again', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 400, text: async () => 'nope' })
    );
    await webhooks.processDeliveryQueue(10, TENANT);
    expect(db.deliveries[0]!.status).toBe('DEAD');

    const replayed = await webhooks.replayDelivery('d1');
    expect(replayed).toBe(true);
    expect(db.deliveries[0]!.status).toBe('PENDING');
    expect(db.deliveries[0]!.attemptCount).toBe(0);
    expect(db.deliveries[0]!.lockedUntil).toBeNull();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' }));
    expect(await webhooks.processDeliveryQueue(10, TENANT)).toBe(1);
    expect(db.deliveries[0]!.status).toBe('DELIVERED');
  });

  it('refuses to replay when the subscription has been deactivated', async () => {
    const db = makeDb([sub()]);
    const webhooks = serviceWith(db);
    await webhooks.enqueueFromDomainEvent(event('evt_1'));
    subs_deactivate(db);
    expect(await webhooks.replayDelivery('d1')).toBe(false);
  });
});

function subs_deactivate(db: ReturnType<typeof makeDb>) {
  db.raw.webhookSubscription.findMany.mockResolvedValue([]);
  // The replay path reads the delivery with its subscription included.
  const row = db.deliveries[0]!;
  db.raw.webhookDelivery.findFirst.mockResolvedValue({
    ...row,
    subscription: {
      id: row.subscriptionId,
      tenantId: row.tenantId,
      name: 'ERP sync',
      targetUrl: 'https://erp.example.test/hooks/nexus',
      secret: ENC_SECRET,
      events: ['quote.created'],
      isActive: false,
      version: 2,
      createdAt: new Date(2026, 11, 1),
      updatedAt: new Date(2026, 11, 1),
    },
  });
}
