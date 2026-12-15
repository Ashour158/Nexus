import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import { runInAmbientTransaction } from '@nexus/shared-types';
import {
  OutboxWriter,
  OutboxNotInTransactionError,
  OutboxPublisher,
  OutboxWriteRefusedError,
  isOutboxWriteRefusal,
} from '../index.js';
import { TOPICS } from '@nexus/kafka';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const THIS_FILE = fileURLToPath(import.meta.url);

/**
 * Every `.scheduleDetached(` call site in the tree, by path and line.
 *
 * The method exists so a detached event is a named, greppable exception. The
 * count is asserted below: a new call site is a deliberate edit to that number,
 * not a second way to publish that nobody notices.
 */
function findScheduleDetachedCallSites(): string[] {
  const hits: string[] = [];
  const skip = new Set(['node_modules', 'dist', '.git', 'coverage', '.next']);
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry)) continue;
      const path = join(dir, entry);
      const stat = statSync(path);
      if (stat.isDirectory()) {
        walk(path);
        continue;
      }
      if (!/\.(ts|tsx|mjs|js)$/.test(entry)) continue;
      if (path === THIS_FILE) continue;
      const lines = readFileSync(path, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (line.includes('.scheduleDetached(')) hits.push(`${path}:${i + 1}`);
      });
    }
  };
  for (const top of ['services', 'packages', 'apps', 'scripts']) {
    walk(join(REPO_ROOT, top));
  }
  return hits;
}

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

  it('refuses to write the row on the base client outside a transaction', async () => {
    const base = { $transaction: vi.fn(), $executeRaw: vi.fn().mockResolvedValue(undefined) };
    const outbox = new OutboxWriter(base as never);

    // This is the defect the refusal exists for: the base client commits on its
    // own connection, so the event can outlive a rolled-back write.
    await expect(
      outbox.schedule(base as never, { topic: TOPICS.CONTACTS, payload: { id: '1' } })
    ).rejects.toBeInstanceOf(OutboxNotInTransactionError);
    await expect(
      outbox.schedule(base as never, { topic: TOPICS.CONTACTS, payload: { id: '1' } })
    ).rejects.toThrow(/scheduleDetached/);
    expect(base.$executeRaw).not.toHaveBeenCalled();
  });

  it('writes on the ambient transaction when it is handed the base client', async () => {
    const base = { $transaction: vi.fn(), $executeRaw: vi.fn().mockResolvedValue(undefined) };
    const ambient = {
      $executeRaw: vi.fn().mockResolvedValue(undefined),
      $executeRawUnsafe: vi.fn().mockResolvedValue(undefined),
    };
    const outbox = new OutboxWriter(base as never);

    await runInAmbientTransaction(ambient as never, () =>
      outbox.schedule(base as never, { topic: TOPICS.CONTACTS, payload: { id: '1' } })
    );

    // The row goes on the transaction that is open, not on the client it was
    // handed, so it commits with the write it announces.
    expect(ambient.$executeRaw).toHaveBeenCalledOnce();
    expect(base.$executeRaw).not.toHaveBeenCalled();
  });

  it('scheduleDetached writes immediately, and nothing in the tree calls it', async () => {
    const base = { $transaction: vi.fn(), $executeRaw: vi.fn().mockResolvedValue(undefined) };
    const outbox = new OutboxWriter(base as never);

    await outbox.scheduleDetached({ topic: TOPICS.CONTACTS, payload: { id: '1' } });
    expect(base.$executeRaw).toHaveBeenCalledOnce();

    // Zero, and the zero is the assertion. A detached event commits on its own
    // connection by design; the moment one exists, this number has to be edited
    // deliberately, with the reason written next to it.
    expect(findScheduleDetachedCallSites()).toEqual([]);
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
    const [sql, topic, tenantId, payload, aggregateId, , headers] = mockClient.$executeRawUnsafe.mock.calls[0];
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
