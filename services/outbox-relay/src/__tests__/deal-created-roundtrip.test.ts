import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Producer } from 'kafkajs';
import type { FastifyBaseLogger } from 'fastify';
import { TOPICS } from '@nexus/kafka';
import { OutboxRelay } from '../relay.js';

/**
 * The writer is imported from the sibling package's source, not from a built
 * copy: the relay package's tsconfig rootDir is its own src, so a static
 * cross-package source import fails typecheck (TS6059). A runtime specifier
 * keeps the test honest - it exercises the real OutboxPublisher code - without
 * pretending a stale dist is the code under test.
 */
const OUTBOX_WRITER = fileURLToPath(new URL('../../../../packages/outbox/src/index.ts', import.meta.url));
const { OutboxPublisher } = (await import(OUTBOX_WRITER)) as {
  OutboxPublisher: new (serviceName: string) => {
    publish: (
      tx: { $executeRawUnsafe: (sql: string, ...values: unknown[]) => Promise<unknown> },
      topic: string,
      payload: unknown,
      meta: { eventType: string; tenantId: string; aggregateId?: string }
    ) => Promise<void>;
  };
};

/**
 * The relay has no model list: it publishes whatever rows the outbox table
 * holds, and rebuilds the event envelope from the row's headers. So the claim
 * "a deal creation reaches Kafka" is the join of two real components, and this
 * test runs both of them instead of asserting either half in isolation:
 *
 *   1. the CRM extension's writer (@nexus/outbox OutboxPublisher), called with
 *      exactly the arguments services/crm-service/src/prisma.ts passes for a
 *      Deal insert, with a transaction client that captures the INSERT;
 *   2. the outbox relay, polling a client that returns that captured row.
 */
describe('deal.created from the outbox write to the published event', () => {
  it('publishes a deal.created envelope with a resolvable id and amount', async () => {
    const captured: { sql: string; values: unknown[] }[] = [];
    const tx = {
      $executeRawUnsafe: async (sql: string, ...values: unknown[]) => {
        captured.push({ sql, values });
      },
    };

    // The row the extension writes: the canonical Deal row plus its source.
    const dealRow = {
      id: 'deal_9',
      tenantId: 'tenant_1',
      name: 'Renewal 2027',
      accountId: 'acct_1',
      ownerId: 'user_1',
      // Prisma.Decimal serialises to a string on the wire.
      amount: '12500.50',
      currency: 'USD',
      pipelineId: 'pipe_1',
      stageId: 'stage_2',
      source: 'crm-service',
    };

    const publisher = new OutboxPublisher('crm-service');
    await publisher.publish(tx, TOPICS.DEALS, dealRow, {
      eventType: 'deal.created',
      tenantId: 'tenant_1',
      aggregateId: 'deal_9',
    });

    expect(captured).toHaveLength(1);
    // Column order as the INSERT binds it:
    // [topic, tenantId, payloadJson, aggregateId, correlationId, headersJson].
    // Every position is destructured by name, and the arity is asserted below,
    // so the next column added to that INSERT breaks this test loudly instead of
    // silently shifting an index.
    const [topic, tenantId, payloadJson, aggregateId, correlationId, headersJson] = captured[0]
      .values as [string, string, string, string, string, string];
    expect(captured[0].values).toHaveLength(6);
    expect(topic).toBe(TOPICS.DEALS);
    expect(tenantId).toBe('tenant_1');
    expect(aggregateId).toBe('deal_9');
    // No correlationId is passed, so the publisher falls back to the event type.
    expect(correlationId).toBe('deal.created');
    expect(JSON.parse(headersJson)).toMatchObject({ eventType: 'deal.created', tenantId: 'tenant_1' });

    // The stored row, as the relay's outboxMessage.findMany returns it.
    const storedRow = {
      id: 'outbox_1',
      topic,
      payload: JSON.parse(payloadJson),
      headers: JSON.parse(headersJson),
      aggregateId,
      status: 'PENDING',
      createdAt: new Date(),
      sentAt: null,
      error: null,
    };

    const prisma = {
      outboxMessage: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([storedRow]),
        update: vi.fn().mockImplementation((args: unknown) => args),
      },
      $transaction: vi.fn().mockImplementation((ops: unknown[]) => Promise.resolve(ops)),
      $disconnect: vi.fn().mockResolvedValue(undefined),
    };
    const producer = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockResolvedValue(undefined),
    } as unknown as Producer;
    const log = {
      info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
      trace: vi.fn(), fatal: vi.fn(), child: vi.fn(() => log),
    } as unknown as FastifyBaseLogger;

    const relay = new OutboxRelay({
      producer,
      services: [{ name: 'crm-service', prisma: prisma as never }],
      log,
      pollIntervalMs: 60_000,
      batchSize: 100,
      maxRetries: 3,
      dlqEnabled: true,
    });

    await relay.start();
    await new Promise((r) => setTimeout(r, 50));

    const send = (producer.send as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
    expect(send).toBeDefined();
    const { topic: sentTopic, messages } = send[0] as { topic: string; messages: { value: string }[] };
    expect(sentTopic).toBe(TOPICS.DEALS);

    const event = JSON.parse(messages[0].value);
    expect(event.type).toBe('deal.created');
    expect(event.tenantId).toBe('tenant_1');
    expect(event.payload.id).toBe('deal_9');
    expect(event.payload.amount).toBe('12500.50');

    await relay.stop();
  });
});
