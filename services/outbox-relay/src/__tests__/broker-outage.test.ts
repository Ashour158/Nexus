/**
 * The broker-outage case, which is the one that decides a cold start.
 *
 * A publish that fails because the broker is not up is not a bad message. Before
 * this, every row hit the retry ceiling and was marked FAILED and routed to the
 * DLQ, so a service that came up before its broker emptied its outbox into the
 * DLQ in the first poll interval — the one moment the outbox must hold.
 *
 * This is its own file rather than two more cases in relay.test.ts because the
 * behaviour under test is the classifier's, not the poll loop's, and a separate
 * harness keeps the mocks honest about which one is being exercised.
 */
import { describe, it, expect, vi } from 'vitest';
import { OutboxRelay } from '../relay.js';

const pendingMsg = {
  id: 'msg-pending',
  topic: 'test.topic',
  key: null,
  payload: { foo: 'bar' },
  headers: {},
  tenantId: 't1',
  aggregateType: 'Order',
  aggregateId: 'a1',
  eventType: 'OrderCreated',
  createdAt: new Date(),
  status: 'PENDING',
  sentAt: null,
  error: null,
};

function createMockPrisma() {
  return {
    outboxMessage: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([pendingMsg]),
      update: vi.fn((args: unknown) => args),
    },
    $transaction: vi.fn((ops: unknown[]) => Promise.resolve(ops)),
    $disconnect: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockProducer() {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockRejectedValue(new Error('The producer is not connected')),
  };
}

function createMockLogger() {
  const log: Record<string, unknown> = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  };
  log.child = vi.fn(() => log);
  return log as never;
}

describe('OutboxRelay when the broker is not up', () => {
  it('leaves the message PENDING instead of marking it FAILED', async () => {
    const prisma = createMockPrisma();
    const producer = createMockProducer();
    const log = createMockLogger() as unknown as {
      warn: ReturnType<typeof vi.fn>;
    };

    const relay = new OutboxRelay({
      producer: producer as never,
      services: [{ name: 'test-svc', prisma: prisma as never }],
      log: log as never,
      pollIntervalMs: 60_000,
      batchSize: 100,
      maxRetries: 1,
      dlqEnabled: true,
      isBrokerReady: () => false,
    });

    await relay.start();
    await new Promise((r) => setTimeout(r, 500));
    await relay.stop();

    // The publish was attempted, so this is not a test of "did nothing".
    expect(producer.send).toHaveBeenCalled();
    // And nothing was written. The batch transaction still runs, with an empty
    // update list: no FAILED status, and nothing routed to the DLQ.
    const writes = prisma.$transaction.mock.calls.length > 0
      ? (prisma.$transaction.mock.calls[0][0] as unknown[])
      : [];
    expect(writes).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'msg-pending' }),
      expect.stringContaining('leaving outbox messages PENDING')
    );
  });

  it('still marks FAILED when the broker is up, so a genuinely bad message does not loop forever', async () => {
    const prisma = createMockPrisma();
    const producer = createMockProducer();

    const relay = new OutboxRelay({
      producer: producer as never,
      services: [{ name: 'test-svc', prisma: prisma as never }],
      log: createMockLogger(),
      pollIntervalMs: 60_000,
      batchSize: 100,
      maxRetries: 1,
      dlqEnabled: false,
      isBrokerReady: () => true,
    });

    await relay.start();
    await new Promise((r) => setTimeout(r, 500));
    await relay.stop();

    const writes = prisma.$transaction.mock.calls[0][0] as Array<{
      data: { status: string };
    }>;
    expect(writes[0].data.status).toBe('FAILED');
  });

  it('does not connect the producer itself when the caller owns the connect', async () => {
    const prisma = createMockPrisma();
    const producer = createMockProducer();

    const relay = new OutboxRelay({
      producer: producer as never,
      services: [{ name: 'test-svc', prisma: prisma as never }],
      log: createMockLogger(),
      pollIntervalMs: 60_000,
      batchSize: 100,
      maxRetries: 1,
      dlqEnabled: false,
      skipProducerConnect: true,
      isBrokerReady: () => false,
    });

    await relay.start();
    await relay.stop();

    // A second connect here is the crash loop coming back in through the side
    // door: the caller's deadline already owns it.
    expect(producer.connect).not.toHaveBeenCalled();
  });
});
