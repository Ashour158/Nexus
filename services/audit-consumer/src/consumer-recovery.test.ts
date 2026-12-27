import { afterEach, expect, it, vi } from 'vitest';
import type { EachMessagePayload } from 'kafkajs';
import { AuditConsumer } from './consumer.js';

const mocks = vi.hoisted(() => ({
  broker: {
    connect: vi.fn(), subscribe: vi.fn(), run: vi.fn(), seek: vi.fn(),
    commitOffsets: vi.fn(), disconnect: vi.fn(),
  },
  table: { findUnique: vi.fn(), create: vi.fn() },
  scope: vi.fn((_context: { tenantId: string }, work: () => Promise<void>) => work()),
}));
vi.mock('@nexus/kafka', () => ({
  TOPICS: { AUDIT: 'nexus.compliance.audit' },
  getKafkaClient: () => ({ consumer: () => mocks.broker }),
}));
vi.mock('@nexus/service-utils', () => ({
  createTenantScopedClient: (client: unknown) => client,
  runInTenantScope: mocks.scope,
}));
vi.mock('../../../node_modules/.prisma/audit-consumer-client/index.js', () => ({
  PrismaClient: class {
    auditLog = mocks.table;
    $disconnect = vi.fn();
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each(['append', 'commit'])('retries the failed audit offset after a lost %s without a duplicate append', async failure => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { broker, table } = mocks;
  const audit = new AuditConsumer('audit-recovery-test');
  const event = {
    id: 'stable-event', tenantId: 'workspace', actorId: 'agent', actorType: 'USER',
    resource: 'Activity', action: 'update', correlationId: 'body-id',
  };
  const topic = 'nexus.compliance.audit';
  const partition = 3;
  const offset = '9007199254740993';
  const resume = vi.fn();
  const pause = vi.fn(() => resume);
  const payload = {
    topic, partition, pause,
    message: {
      offset, value: Buffer.from(JSON.stringify(event)),
      headers: failure === 'append' ? {} : { correlationId: Buffer.from('header-id') },
    },
  } as unknown as EachMessagePayload;
  const persisted = new Set<string>();
  table.findUnique.mockImplementation(async ({ where }) => persisted.has(where.id) ? { id: where.id } : null);
  table.create.mockImplementation(async ({ data }) => {
    expect(persisted.has(data.id)).toBe(false);
    persisted.add(data.id);
  });
  if (failure === 'append') table.create.mockRejectedValueOnce(new Error('database offline'));
  else broker.commitOffsets.mockRejectedValueOnce(new Error('lost commit acknowledgement'));

  try {
    await audit.start();
    expect(broker.subscribe).toHaveBeenCalledWith({ topic, fromBeginning: true });
    const { eachMessage, autoCommit } = broker.run.mock.calls[0]![0];
    expect(autoCommit).toBe(false);
    await eachMessage(payload);
    expect(broker.commitOffsets).toHaveBeenCalledTimes(failure === 'append' ? 0 : 1);
    expect(broker.seek).toHaveBeenCalledWith({ topic, partition, offset });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(resume).toHaveBeenCalledTimes(1);

    await eachMessage(payload);
    await eachMessage(payload);
    expect(broker.seek).toHaveBeenCalledTimes(1);
    expect(mocks.scope).toHaveBeenCalledWith({ tenantId: event.tenantId }, expect.any(Function));
    expect(table.findUnique).toHaveBeenCalledTimes(3);
    expect(table.create).toHaveBeenCalledTimes(failure === 'append' ? 2 : 1);
    expect(table.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        ...event, correlationId: failure === 'append' ? 'body-id' : 'header-id',
      }),
    });
    expect([...persisted]).toEqual([event.id]);
    expect(broker.commitOffsets).toHaveBeenLastCalledWith([{ topic, partition, offset: '9007199254740994' }]);
  } finally {
    await audit.stop();
  }
});

it('does not start a runner when subscription completes during shutdown', async () => {
  const audit = new AuditConsumer('audit-stop-test');
  let finish!: () => void;
  mocks.broker.subscribe.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const starting = audit.start({ connect: false });
  await audit.stop();
  finish();
  await starting;
  expect(mocks.broker.run).not.toHaveBeenCalled();
  expect(audit.isRunning()).toBe(false);
});
