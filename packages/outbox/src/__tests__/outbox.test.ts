import { describe, it, expect, vi } from 'vitest';
import { OutboxWriter, OutboxPublisher, OutboxWriteRefusedError, isOutboxWriteRefusal } from '../index.js';
import { TOPICS } from '@nexus/kafka';

describe('OutboxWriter', () => {
  const mockPrisma = {
    $transaction: vi.fn((fn) => fn(mockTx)),
  };

  const mockTx = {
    $executeRaw: vi.fn().mockResolvedValue(undefined),
  };

  it('schedules a message in transaction', async () => {
    const outbox = new OutboxWriter(mockPrisma as any);
    await outbox.withTransaction(async (tx, writer) => {
      await writer.schedule(tx, {
        topic: TOPICS.CONTACTS,
        payload: { id: '123', name: 'Test' },
        aggregateId: '123',
      });
    });
    expect(mockTx.$executeRaw).toHaveBeenCalled();
  });
});

describe('OutboxPublisher', () => {
  const mockClient = {
    $executeRawUnsafe: vi.fn().mockResolvedValue(undefined),
  };

  it('publishes an event via $executeRawUnsafe', async () => {
    const publisher = new OutboxPublisher('test-service');
    await publisher.publish(
      mockClient as any,
      TOPICS.CONTACTS,
      { id: '123' },
      { eventType: 'contact.created', tenantId: 't1', aggregateId: '123' }
    );
    expect(mockClient.$executeRawUnsafe).toHaveBeenCalledOnce();
    const [sql, topic, tenantId, payload, aggregateId, correlationId, headers] = mockClient.$executeRawUnsafe.mock.calls[0];
    expect(topic).toBe(TOPICS.CONTACTS);
    // The tenant goes into the tenantId COLUMN, which is what the row level
    // security policies scope by. Leaving it out is what made the write fail
    // under RLS and, when it landed anyway, hid the row from the tenant that
    // wrote it.
    expect(sql).toContain('"tenantId"');
    expect(tenantId).toBe('t1');
    expect(JSON.parse(payload)).toEqual({ id: '123' });
    expect(aggregateId).toBe('123');
    // The headers copy stays: the relay reads the tenant from there.
    expect(JSON.parse(headers)).toMatchObject({ eventType: 'contact.created', source: 'test-service', tenantId: 't1' });
  });
});

describe('isOutboxWriteRefusal', () => {
  it('treats a row level security refusal as a bug, not as weather', () => {
    // What Prisma throws for a raw statement the database refused: P2010 with
    // the SQLSTATE in meta.code.
    const refused = Object.assign(new Error('Raw query failed'), {
      code: 'P2010',
      meta: { code: '42501', message: 'new row violates row-level security policy for table "OutboxMessage"' },
    });
    expect(isOutboxWriteRefusal(refused)).toBe(true);
  });

  it('treats the integrity classes the same way', () => {
    expect(isOutboxWriteRefusal(Object.assign(new Error('fk'), { code: 'P2003' }))).toBe(true);
    expect(isOutboxWriteRefusal(Object.assign(new Error('unique'), { code: 'P2002' }))).toBe(true);
    expect(isOutboxWriteRefusal(Object.assign(new Error('raw'), { code: 'P2010', meta: { code: '23502' } }))).toBe(true);
  });

  it('does not treat a transport failure as a refusal', () => {
    expect(isOutboxWriteRefusal(new Error('ECONNREFUSED 127.0.0.1:5432'))).toBe(false);
    expect(isOutboxWriteRefusal(Object.assign(new Error('timeout'), { code: 'P1001' }))).toBe(false);
    expect(isOutboxWriteRefusal(undefined)).toBe(false);
  });

  it('recognises the error it raises itself', () => {
    expect(isOutboxWriteRefusal(new OutboxWriteRefusedError('refused'))).toBe(true);
  });
});

describe('OutboxPublisher refusal', () => {
  it('raises OutboxWriteRefusedError when the database refuses the row', async () => {
    const refused = Object.assign(new Error('Raw query failed'), {
      code: 'P2010',
      meta: { code: '42501', message: 'new row violates row-level security policy for table "OutboxMessage"' },
    });
    const client = { $executeRawUnsafe: vi.fn().mockRejectedValue(refused) };
    const publisher = new OutboxPublisher('test-service');

    await expect(
      publisher.publish(client as any, TOPICS.CONTACTS, { id: '1' }, { eventType: 'contact.created', tenantId: 't1' })
    ).rejects.toBeInstanceOf(OutboxWriteRefusedError);
  });

  it('passes a transport failure through unchanged, so the caller can decide', async () => {
    const transport = Object.assign(new Error('connect ECONNREFUSED'), { code: 'P1001' });
    const client = { $executeRawUnsafe: vi.fn().mockRejectedValue(transport) };
    const publisher = new OutboxPublisher('test-service');

    await expect(
      publisher.publish(client as any, TOPICS.CONTACTS, { id: '1' }, { eventType: 'contact.created', tenantId: 't1' })
    ).rejects.toBe(transport);
  });
});
