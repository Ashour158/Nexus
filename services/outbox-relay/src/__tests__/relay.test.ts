import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OutboxRelay } from '../relay.js';
import type { Producer } from 'kafkajs';
import type { FastifyBaseLogger } from 'fastify';

function createMockProducer(): Producer {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue(undefined),
  } as unknown as Producer;
}

function createMockLogger(): FastifyBaseLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => createMockLogger()),
  } as unknown as FastifyBaseLogger;
}

function createMockPrisma(messages: unknown[] = []) {
  return {
    outboxMessage: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue(messages),
      update: vi.fn().mockImplementation((args: unknown) => args),
    },
    $transaction: vi.fn().mockImplementation((ops: unknown[]) =>
      Promise.resolve(ops)
    ),
    $disconnect: vi.fn().mockResolvedValue(undefined),
  };
}

describe('OutboxRelay', () => {
  it('shares overlapping polls and sends only from the process that won the lease', async () => {
    const prisma = createMockPrisma([{ id: 'one', status: 'PENDING', updatedAt: new Date() }]);
    prisma.outboxMessage.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    const svc = { name: 'test', prisma: prisma as any };
    const producer = createMockProducer();
    const make = () => new OutboxRelay({ producer, services: [svc], log: createMockLogger(),
      pollIntervalMs: 1000, batchSize: 10, maxRetries: 1, dlqEnabled: false });
    const first = make();
    await Promise.all([first['pollService'](svc), first['pollService'](svc), make()['pollService'](svc)]);
    expect(prisma.outboxMessage.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.outboxMessage.updateMany).toHaveBeenCalledTimes(2);
    expect(producer.send).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    vi.useRealTimers();
  });

  it('should poll and publish messages', async () => {
    const msg = {
      id: 'msg-1',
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

    const mockPrisma = createMockPrisma([msg]);
    const producer = createMockProducer();
    const relay = new OutboxRelay({
      producer,
      services: [{ name: 'test-svc', prisma: mockPrisma as any }],
      log: createMockLogger(),
      pollIntervalMs: 5000,
      batchSize: 100,
      maxRetries: 3,
      dlqEnabled: true,
    });

    await relay.start();
    await new Promise((r) => setTimeout(r, 50));

    expect(mockPrisma.outboxMessage.findMany).toHaveBeenCalledWith({
      where: { OR: [{ status: 'PENDING' }, { status: 'PROCESSING', updatedAt: { lt: expect.any(Date) } }] },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });

    expect(producer.send).toHaveBeenCalledWith({
      topic: 'test.topic',
      messages: [
        expect.objectContaining({
          key: 'msg-1',
          value: expect.stringContaining('"payload":{"foo":"bar"}'),
        }),
      ],
    });

    expect(mockPrisma.$transaction).toHaveBeenCalled();
    const txCalls = mockPrisma.$transaction.mock.calls[0][0];
    expect(txCalls.length).toBe(1);
    expect(txCalls[0]).toEqual(
      expect.objectContaining({
        where: { id: 'msg-1', status: 'PROCESSING', updatedAt: expect.any(Date) },
        data: expect.objectContaining({ status: 'SENT', sentAt: expect.any(Date) }),
      })
    );

    await relay.stop();
  });

  it('should mark a permanently failed publish FAILED', async () => {
    const msg = {
      id: 'msg-2',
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

    const mockPrisma = createMockPrisma([msg]);
    const producer = createMockProducer();
    (producer.send as any).mockRejectedValue(new Error('Kafka down'));

    const relay = new OutboxRelay({
      producer,
      services: [{ name: 'test-svc', prisma: mockPrisma as any }],
      log: createMockLogger(),
      pollIntervalMs: 5000,
      batchSize: 100,
      maxRetries: 1,
      dlqEnabled: false,
    });

    await relay.start();
    await new Promise((r) => setTimeout(r, 200));

    expect(mockPrisma.$transaction).toHaveBeenCalled();
    const txCalls = mockPrisma.$transaction.mock.calls[0][0];
    expect(txCalls[0]).toEqual(
      expect.objectContaining({
        where: { id: 'msg-2', status: 'PROCESSING', updatedAt: expect.any(Date) },
        data: expect.objectContaining({
          status: 'FAILED',
          error: 'Kafka down',
        }),
      })
    );

    await relay.stop();
  });

  it('should send to DLQ when max retries reached', async () => {
    const msg = {
      id: 'msg-3',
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

    const mockPrisma = createMockPrisma([msg]);
    const producer = createMockProducer();
    (producer.send as any).mockRejectedValue(new Error('Kafka down'));

    const relay = new OutboxRelay({
      producer,
      services: [{ name: 'test-svc', prisma: mockPrisma as any }],
      log: createMockLogger(),
      pollIntervalMs: 5000,
      batchSize: 100,
      maxRetries: 0,
      dlqEnabled: true,
    });

    await relay.start();
    await new Promise((r) => setTimeout(r, 50));

    // First call is the main topic attempt, second is DLQ
    expect(producer.send).toHaveBeenCalledTimes(2);
    expect(producer.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        topic: 'test.topic.dlq',
        messages: [
          expect.objectContaining({
            key: 'msg-3',
            value: JSON.stringify({ foo: 'bar' }),
            headers: expect.objectContaining({
              originalTopic: 'test.topic',
              errorMessage: 'Kafka down',
            }),
          }),
        ],
      })
    );

    await relay.stop();
  });

  it('records idle and successfully committed relay intervals', async () => {
    const message = {
      id: 'observed', topic: 'test.topic', payload: {}, headers: {}, aggregateId: null,
      status: 'PENDING', createdAt: new Date(), sentAt: null, error: null,
    };
    const prisma = createMockPrisma([]);
    const effectProbes = { registerEngine: vi.fn(), recordInterval: vi.fn(), recordIntervalFailure: vi.fn() };
    const relay = new OutboxRelay({ producer: createMockProducer(), services: [{ name: 'svc', prisma: prisma as any }], log: createMockLogger(), pollIntervalMs: 5000, batchSize: 10, maxRetries: 0, dlqEnabled: false, effectProbes: effectProbes as any });
    await relay.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(effectProbes.recordInterval).toHaveBeenCalledWith('svc', 0, 0);

    prisma.outboxMessage.findMany.mockResolvedValueOnce([message]);
    await (relay as any).pollService({ name: 'svc', prisma });
    expect(effectProbes.recordInterval).toHaveBeenLastCalledWith('svc', 1, 1);
    await relay.stop();
  });

  it('records a failed poll/commit as a probe failure, not zero output', async () => {
    const prisma = createMockPrisma([]);
    prisma.outboxMessage.findMany.mockRejectedValue(new Error('db down'));
    const effectProbes = { registerEngine: vi.fn(), recordInterval: vi.fn(), recordIntervalFailure: vi.fn() };
    const relay = new OutboxRelay({ producer: createMockProducer(), services: [{ name: 'svc', prisma: prisma as any }], log: createMockLogger(), pollIntervalMs: 5000, batchSize: 10, maxRetries: 0, dlqEnabled: false, effectProbes: effectProbes as any });
    await (relay as any).pollService({ name: 'svc', prisma });
    expect(effectProbes.recordIntervalFailure).toHaveBeenCalledWith('svc', expect.any(Error));
    expect(effectProbes.recordInterval).not.toHaveBeenCalled();
  });

  it('records an idle interval when a transient fetch failure retries to an empty result', async () => {
    vi.useFakeTimers();
    const prisma = createMockPrisma([]);
    prisma.outboxMessage.findMany
      .mockRejectedValueOnce(new Error('transient db failure'))
      .mockResolvedValueOnce([]);
    const effectProbes = { registerEngine: vi.fn(), recordInterval: vi.fn(), recordIntervalFailure: vi.fn() };
    const relay = new OutboxRelay({ producer: createMockProducer(), services: [{ name: 'svc', prisma: prisma as any }], log: createMockLogger(), pollIntervalMs: 5000, batchSize: 10, maxRetries: 0, dlqEnabled: false, effectProbes: effectProbes as any });
    const poll = (relay as any).pollService({ name: 'svc', prisma });
    await vi.advanceTimersByTimeAsync(500);
    await poll;
    expect(effectProbes.recordInterval).toHaveBeenCalledWith('svc', 0, 0);
    expect(effectProbes.recordIntervalFailure).not.toHaveBeenCalled();
  });
});
