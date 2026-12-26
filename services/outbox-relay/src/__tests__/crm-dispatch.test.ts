import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/outbox-relay-client/index.js';
import { crmBatch, crmIndexReady, type CrmRow } from '../crm-dispatch.js';
import { OutboxRelay } from '../relay.js';

const url = process.env.NEXUS_TEST_CRM_DATABASE_URL;
it.skipIf(!url)('seeks past a large CRM tenant, breaks ties by id and rotates across pages', async () => {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
      !/^\/(qa_[a-z0-9_]+|nexus_suite_crm_service|nexus_crm|nexus_verify_crm)$/.test(target.pathname)) {
    throw Error('Expected isolated local CRM database');
  }
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    await db.$transaction(async tx => {
      // The temp relation shadows the real outbox only on this connection.
      await tx.$executeRaw`CREATE TEMP TABLE "OutboxMessage" (
        id text PRIMARY KEY, "tenantId" text, topic text DEFAULT 'demo', headers jsonb DEFAULT '{}',
        payload jsonb DEFAULT '{}', "aggregateId" text, status text DEFAULT 'PENDING',
        "createdAt" timestamp DEFAULT now(), "updatedAt" timestamp DEFAULT now(),
        "sentAt" timestamp, error text) ON COMMIT DROP`;
      expect(await crmIndexReady(tx)).toBe(false);
      const migration = readFileSync(new URL(
        '../../../crm-service/prisma/migrations/20261229010000_outbox_tenant_dispatch/migration.sql',
        import.meta.url
      ), 'utf8');
      await tx.$executeRawUnsafe(migration);
      expect(await crmIndexReady(tx)).toBe(true);
      expect((await crmBatch(tx, '', 2)).rows).toEqual([]);
      await tx.$executeRaw`INSERT INTO "OutboxMessage" (id, "tenantId", "createdAt")
        SELECT 'a' || lpad(n::text, 5, '0'), 'a', now() - interval '1 day' FROM generate_series(1,10000) n`;
      await tx.$executeRaw`INSERT INTO "OutboxMessage" (id, "tenantId", status, headers) VALUES
        ('b2', 'b', 'PENDING', '{}'), ('b1', 'b', 'PROCESSING', '{}'),
        ('c1', NULL, 'PENDING', '{"tenantId":"c"}'), ('z', 'z', 'SENT', '{}')`;
      const first = await crmBatch(tx, '', 2);
      expect(first.rows.map(r => r.id)).toEqual(['a00001', 'b1']);
      expect(first.cursor).toBe('b');
      const second = await crmBatch(tx, first.cursor, 2);
      expect(second.rows.map(r => r.id)).toEqual(['c1', 'a00001']);
      expect(second.cursor).toBe('a');
      const multiple = await crmBatch(tx, '', 6);
      expect(multiple.rows.map(r => r.id)).toEqual(['a00001', 'b1', 'c1', 'a00002', 'b2', 'a00003']);
    }, { timeout: 20_000 });
  } finally {
    await db.$disconnect();
  }
}, 30_000);

function message(id: string, dispatchTenant: string, leased = false): CrmRow {
  return {
    id, dispatchTenant, topic: 'crm.event', payload: { id }, headers: { tenantId: dispatchTenant, eventType: 'demo' },
    createdAt: new Date(), updatedAt: new Date(), sentAt: null, status: leased ? 'PROCESSING' : 'PENDING',
    aggregateId: null, error: null,
  };
}

function setup(rows: CrmRow[], ready = true, maxRetries = 1) {
  const send = vi.fn().mockResolvedValue(undefined);
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const update = vi.fn().mockResolvedValue({});
  const findMany = vi.fn().mockResolvedValue(rows);
  const query = vi.fn().mockResolvedValueOnce([{ ready }]).mockResolvedValue(rows);
  const svc = {
    name: 'crm',
    prisma: { $queryRaw: query, outboxMessage: { findMany, updateMany, update },
      $transaction: (pending: Promise<unknown>[]) => Promise.all(pending) } as unknown as PrismaClient,
  };
  const relay = new OutboxRelay({
    services: [svc], producer: { send } as never,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    pollIntervalMs: 5000, batchSize: 10, maxRetries, dlqEnabled: false,
    isBrokerReady: () => true,
  });
  return { send, updateMany, update, findMany, query, poll: () => relay['pollService'](svc) };
}

it.each([true, false])('a live lease or lost claim blocks only its own tenant (processing=%s)', async processing => {
  const { poll, updateMany, send } = setup([message('a1', 'a', processing), message('b1', 'b'), message('a2', 'a')]);
  updateMany.mockResolvedValueOnce({ count: 0 });
  await poll();
  expect(updateMany.mock.calls.map(([op]) => op.where.id)).toEqual(['a1', 'b1']);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0].messages[0].key).toBe('b');
});

it('retains the stable event id on retry and commits the earlier lease before advancing', async () => {
  const old = message('a1', 'a', true);
  old.updatedAt = new Date(Date.now() - 600_000);
  const { poll, updateMany, send, update } = setup([old, message('a2', 'a')]);
  send.mockRejectedValueOnce(new Error('broker timeout'));
  await poll();
  const claim = updateMany.mock.calls[0]![0].where;
  expect(claim.updatedAt).toEqual(old.updatedAt);
  expect(claim.OR[1].updatedAt.lt.getTime()).toBeGreaterThan(old.updatedAt.getTime());
  expect(send.mock.calls.map(([op]) => JSON.parse(op.messages[0].value).eventId)).toEqual(['a1', 'a1', 'a2']);
  expect(update.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[2]!);
});

it('uses the previous poll when the CRM index is absent', async () => {
  const { poll, query, findMany, send } = setup([message('legacy', 'tenant')], false);
  await poll();
  expect(query).toHaveBeenCalledTimes(1);
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { createdAt: 'asc' }, take: 10 }));
  expect(send).toHaveBeenCalledTimes(1);
});

function activityReminder(): CrmRow {
  return {
    ...message('event1', 'a'),
    topic: 'nexus.platform.notifications',
    headers: { tenantId: 'a', source: 'crm-service', eventType: 'notification.requested' },
    aggregateId: 'activity1',
    payload: {
      channel: 'reminder', source: 'Activity', sourceId: 'activity1',
      version: '580677', reminderKey: 'TASK_DUE', userId: 'owner',
      dueAt: '2027-01-03T07:33:05.378+00:00', actionUrl: '/tasks', variables: {},
    },
  };
}

it('recovers a connected producer timeout on a later poll with the same event and revision', async () => {
  const reminder = activityReminder();
  const rows = [reminder, message('next', 'a'), message('other', 'b')];
  const { poll, send, update, updateMany } = setup(rows, true, 0);
  send.mockRejectedValueOnce(new Error('Connection timeout'));
  await poll();
  expect(update.mock.calls[0]![0]).toMatchObject({
    where: { id: 'event1', status: 'PROCESSING', updatedAt: updateMany.mock.calls[0]![0].data.updatedAt },
    data: { status: 'PENDING' },
  });
  expect(send.mock.calls.map(([op]) => JSON.parse(op.messages[0].value).eventId)).toEqual(['event1', 'other']);
  rows.pop();
  await poll();
  expect(send.mock.calls[2]![0]).toEqual(send.mock.calls[0]![0]);
  expect(update.mock.calls[2]![0].data).toMatchObject({ status: 'SENT', error: null });
  expect(JSON.parse(send.mock.calls[3]![0].messages[0].value).eventId).toBe('next');
});

it.each(['email', 'invalid version', 'wrong tenant', 'wrong source', 'permanent failure'])(
  'retains terminal failure handling for %s', async scenario => {
    const reminder = activityReminder();
    const payload = reminder.payload as Record<string, unknown>;
    if (scenario === 'email') payload.channel = 'email';
    if (scenario === 'invalid version') payload.version = '0';
    if (scenario === 'wrong tenant') reminder.dispatchTenant = 'b';
    if (scenario === 'wrong source') payload.sourceId = 'different';
    const { poll, send, update } = setup([reminder], true, 0);
    send.mockRejectedValueOnce(new Error(scenario === 'permanent failure' ? 'record too large' : 'Connection timeout'));
    await poll();
    expect(update.mock.calls[0]![0].data.status).toBe('FAILED');
  }
);
