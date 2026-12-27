import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/outbox-relay-client/index.js';
import { crmBatch, crmDispatchIndexes, type CrmRow } from '../crm-dispatch.js';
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
        id text PRIMARY KEY, "eventType" text, "tenantId" text, topic text DEFAULT 'demo', headers jsonb DEFAULT '{}',
        payload jsonb DEFAULT '{}', "aggregateId" text, status text DEFAULT 'PENDING',
        "createdAt" timestamp DEFAULT now(), "updatedAt" timestamp DEFAULT now(),
        "sentAt" timestamp, error text) ON COMMIT DROP`;
      expect(await crmDispatchIndexes(tx)).toEqual({ ready: false, split: false });
      const migration = readFileSync(new URL(
        '../../../crm-service/prisma/migrations/20261229010000_outbox_tenant_dispatch/migration.sql',
        import.meta.url
      ), 'utf8');
      await tx.$executeRawUnsafe(migration);
      expect(await crmDispatchIndexes(tx)).toEqual({ ready: true, split: false });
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
      // Isolate the migration's SQL function as well as its indexes.
      await tx.$executeRaw`CREATE SCHEMA dispatch_test`;
      await tx.$executeRaw`SET LOCAL search_path TO dispatch_test,public`;
      const migration2 = readFileSync(new URL(
        '../../../crm-service/prisma/migrations/20261230010000_outbox_activity_dispatch/migration.sql',
        import.meta.url
      ), 'utf8');
      for (const statement of migration2.trim().split(/;\s*(?=--)/)) {
        await tx.$executeRawUnsafe(statement);
      }
      expect(await crmDispatchIndexes(tx)).toEqual({ ready: true, split: true });
      expect((await crmBatch(tx, '', 6, true)).rows.map(r => r.id))
        .toEqual(multiple.rows.map(r => r.id));
      await tx.$executeRaw`TRUNCATE "OutboxMessage"`;
      const sample = activityReminder();
      await tx.$executeRaw`INSERT INTO "OutboxMessage"
        (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, "createdAt")
        SELECT 'p' || lpad(n::text, 5, '0'), ${sample.topic}, 'a', 'activity' || n, 'notification.requested',
          ${JSON.stringify(sample.headers)}::jsonb,
          ${JSON.stringify(sample.payload)}::jsonb || jsonb_build_object('sourceId', 'activity' || n),
          now() - interval '1 day' FROM generate_series(1,10000) n`;
      await tx.$executeRaw`INSERT INTO "OutboxMessage" (id, "tenantId", "aggregateId") VALUES
        ('live1','a','account'), ('live2','a','account'), ('other','b','activity1')`;
      await tx.$executeRaw`ANALYZE "OutboxMessage"`;
      const mixed = await crmBatch(tx, '', 6, true);
      expect(mixed.rows.map(r => r.id)).toEqual(['live1','other','p00001','live2','p00002','p00003']);
      expect(mixed.rows.map(r => r.dispatchProjection)).toEqual([false,false,true,false,true,true]);
      const cycle: string[] = [];
      let cursor = '', preference = false;
      for (let n = 0; n < 5; n++) {
        const page = await crmBatch(tx, cursor, 1, true, preference);
        cycle.push(page.rows[0]!.id);
        cursor = page.cursor;
        preference = page.preferProjection;
      }
      expect(cycle).toEqual(['live1', 'other', 'p00001', 'other', 'live1']);

      // An ordinary Activity references a projection at the end of the import.
      // Its oldest revision must be promoted, without duplicating it in a batch
      // or bypassing it when leased. The next account edit resumes after both.
      await tx.$executeRaw`UPDATE "OutboxMessage" SET "aggregateId" = 'activity10000' WHERE id = 'live1'`;
      await tx.$executeRaw`INSERT INTO "OutboxMessage"
        (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, "createdAt", status)
        SELECT 'prior', topic, "tenantId", "aggregateId", "eventType", headers,
          payload || '{"version":"1"}', "createdAt", 'PROCESSING'
        FROM "OutboxMessage" WHERE id = 'p10000'`;
      await tx.$executeRaw`UPDATE "OutboxMessage" SET "createdAt" = now() - interval '12 hours' WHERE id = 'p10000'`;
      const protectedPage = await crmBatch(tx, '', 4, true);
      expect(protectedPage.rows.map(r => r.id)).toEqual(['prior','other','p00001','p00002']);
      expect(protectedPage.rows[0]).toMatchObject({ dispatchProjection: true, status: 'PROCESSING' });
      await tx.$executeRaw`UPDATE "OutboxMessage" SET status = 'SENT' WHERE id = 'prior'`;
      expect((await crmBatch(tx, '', 4, true)).rows.map(r => r.id)).toEqual(['p10000','other','p00001','p00002']);
      await tx.$executeRaw`UPDATE "OutboxMessage" SET status = 'SENT' WHERE id = 'p10000'`;
      expect((await crmBatch(tx, '', 4, true)).rows.map(r => r.id)).toEqual(['live1','other','p00001','live2']);

      // A lease on an earlier projection fences the matching aggregate and
      // the remainder of that ordered lane. An unrelated tenant still moves.
      await tx.$executeRaw`UPDATE "OutboxMessage" SET status = 'PROCESSING' WHERE id = 'p00001'`;
      await tx.$executeRaw`UPDATE "OutboxMessage" SET "aggregateId" = 'activity1' WHERE id = 'live1'`;
      expect((await crmBatch(tx, '', 3, true)).rows.map(r => r.id)).toEqual(['p00001','other','p00002']);
      await tx.$executeRaw`UPDATE "OutboxMessage" SET status = 'SENT' WHERE id = 'p00001'`;
      expect((await crmBatch(tx, '', 3, true)).rows.map(r => r.id)).toEqual(['live1','other','p00002']);
      // Reverse direction. An older ordinary event blocks the projection.
      await tx.$executeRaw`UPDATE "OutboxMessage" SET "aggregateId" = 'activity2',
        "createdAt" = now() - interval '2 days' WHERE id = 'live1'`;
      expect((await crmBatch(tx, '', 4, true)).rows.map(r => r.id)).toEqual(['live1','other','live2']);
      await tx.$executeRaw`UPDATE "OutboxMessage" SET status = 'SENT' WHERE id IN ('live1','live2','other')`;
      await tx.$executeRaw`UPDATE "OutboxMessage" SET payload = payload || '{"channel":"email"}' WHERE id = 'p09501'`;
      await tx.$executeRaw`UPDATE "OutboxMessage" SET payload = payload || '{"version":"9223372036854775808"}' WHERE id = 'p09502'`;
      await tx.$executeRaw`UPDATE "OutboxMessage" SET headers = headers || '{"tenantId":"x"}' WHERE id = 'p09503'`;
      expect((await crmBatch(tx, '', 6, true)).rows.map(r => r.id))
        .toEqual(['p09501','p00002','p09502','p00003','p09503','p00004']);
      await tx.$executeRaw`DROP SCHEMA dispatch_test CASCADE`;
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
      $transaction: (pending: Promise<unknown>[] | ((client: unknown) => Promise<unknown>)) =>
        typeof pending === 'function' ? pending({ outboxMessage: { updateMany } }) : Promise.all(pending) } as unknown as PrismaClient,
  };
  const relay = new OutboxRelay({
    services: [svc], producer: { send } as never,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    pollIntervalMs: 5000, batchSize: 10, maxRetries, dlqEnabled: false,
    isBrokerReady: () => true,
  });
  return { relay, send, updateMany, update, findMany, query, poll: () => relay['pollService'](svc) };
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

it.each(['claim lost', 'uncertain acknowledgement'])(
  'isolates the projection lane barrier on %s while leaving same-tenant CRM traffic live', async scenario => {
    const reminder = { ...activityReminder(), dispatchProjection: true };
    const later = { ...reminder, id: 'later' };
    const rows = [reminder, message('account', 'a'), later, message('other', 'b')];
    const { poll, send, update, updateMany } = setup(rows, true, 0);
    if (scenario === 'claim lost') updateMany.mockResolvedValueOnce({ count: 0 });
    else send.mockRejectedValueOnce(new Error('Connection timeout'));
    await poll();
    expect(updateMany.mock.calls.map(([op]) => op.where.id)).toEqual(['event1','account','other']);
    expect(update.mock.calls.filter(([op]) => op.data.status === 'SENT').map(([op]) => op.where.id))
      .toEqual(['account', 'other']);
    if (scenario === 'uncertain acknowledgement') {
      expect(update.mock.calls[0]![0].data.status).toBe('PENDING');
    }
  }
);

it('keeps a live ordinary claim from blocking independent projections in the same tenant', async () => {
  const rows = [message('first', 'a', true), { ...activityReminder(), dispatchProjection: true }, message('last', 'a')];
  const { poll, update, updateMany } = setup(rows);
  updateMany.mockResolvedValueOnce({ count: 0 });
  await poll();
  expect(updateMany.mock.calls.map(([op]) => op.where.id)).toEqual(['first','event1']);
  expect(update.mock.calls[0]![0]).toMatchObject({ where: { id: 'event1' }, data: { status: 'SENT' } });
});

it('checks for interactive work after a full batch and sleeps after a partial batch', async () => {
  const { relay, query, poll, send } = setup([]);
  query.mockReset().mockResolvedValueOnce([{ ready: true, split: true }])
    .mockResolvedValueOnce(Array.from({ length: 10 }, (_, n) => ({
      ...message('reminder' + n, 'a'), dispatchProjection: true, preferred: true,
    })))
    .mockResolvedValueOnce([message('account', 'a')]);
  relay['running'] = true;
  try {
    await Promise.all([poll(), poll()]);
    expect(send).toHaveBeenCalledTimes(11);
    expect(query).toHaveBeenCalledTimes(3);
    expect(JSON.parse(send.mock.calls[10]![0].messages[0].value).eventId).toBe('account');
  } finally { relay['running'] = false; }
});

it('does not immediately repoll a full batch held by a competing relay', async () => {
  const { relay, query, poll, send, updateMany } = setup([]);
  query.mockReset().mockResolvedValueOnce([{ ready: true, split: true }])
    .mockResolvedValueOnce(Array.from({ length: 10 }, (_, n) => message('locked' + n, 'a', true)));
  updateMany.mockResolvedValue({ count: 0 });
  relay['running'] = true;
  try {
    await poll();
    expect(send).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(2);
  } finally { relay['running'] = false; }
});

function projectionBatch() {
  const rows = ['task-a', 'task-b'].map((aggregateId, i) => {
    const row = activityReminder();
    return { ...row, dispatchProjection: true, aggregateId, id: 'evt' + i,
      payload: { ...row.payload as object, sourceId: aggregateId } };
  });
  const fixture = setup(rows);
  fixture.query.mockReset().mockResolvedValueOnce([{ ready: true, split: true }]).mockResolvedValue(rows);
  fixture.updateMany.mockResolvedValue({ count: 2 });
  return { ...fixture, rows };
}

it('claims an independent reminder page together and finalizes only its own leases', async () => {
  const { poll, send, updateMany } = projectionBatch();
  await poll();
  expect(send).toHaveBeenCalledTimes(1);
  const { messages } = send.mock.calls[0]![0];
  expect(messages.map((m: {value:string}) => JSON.parse(m.value).eventId)).toEqual(['evt0','evt1']);
  const claim = updateMany.mock.calls[0]![0];
  expect(claim.where.OR).toHaveLength(2);
  expect(updateMany.mock.calls[1]![0]).toMatchObject({
    where: { id: { in: ['evt0','evt1'] }, status: 'PROCESSING', updatedAt: claim.data.updatedAt },
    data: { status: 'SENT' },
  });
});

it('aborts the whole page on contention before sending anything', async () => {
  const { poll, send, updateMany } = projectionBatch();
  updateMany.mockResolvedValueOnce({ count: 1 });
  await poll();
  expect(send).not.toHaveBeenCalled();
  expect(updateMany).toHaveBeenCalledTimes(1);
});

it('retries uncertain pages individually with the original event IDs', async () => {
  const { poll, send, updateMany, rows } = projectionBatch();
  send.mockRejectedValueOnce(new Error('timeout'));
  await poll();
  const release = updateMany.mock.calls[1]![0].data;
  expect(release.status).toBe('PENDING');
  expect(release.error).toBeTruthy();
  for (const row of rows) row.error = release.error;
  updateMany.mockResolvedValue({ count: 1 });
  await poll();
  expect(send.mock.calls.slice(1).map(([op]) => JSON.parse(op.messages[0].value).eventId))
    .toEqual(['evt0', 'evt1']);
});

function mixedPage() {
  const batch = projectionBatch();
  const rows: CrmRow[] = [message('first', 'a'), batch.rows[0]!, message('second', 'a'), batch.rows[1]!];
  rows[0]!.aggregateId = rows[2]!.aggregateId = 'same-account';
  batch.query.mockReset().mockResolvedValueOnce([{ ready: true, split: true }]).mockResolvedValue(rows);
  batch.updateMany.mockImplementation(async op => ({ count: op.where.OR?.[0]?.id || op.where.id?.in ? 2 : 1 }));
  const ids = () => batch.send.mock.calls.map(([op]) =>
    op.messages.map((m: {value:string}) => JSON.parse(m.value).eventId));
  return { ...batch, rows, ids };
}

it('batches mixed projections at their first slot without grouping ordinary events', async () => {
  const { poll, ids, updateMany } = mixedPage();
  await poll();
  expect(ids()).toEqual([['first'], ['evt0','evt1'], ['second']]);
  expect(updateMany).toHaveBeenCalledTimes(4);
  expect(updateMany.mock.calls[1]![0].where.OR.map((r: {id:string}) => r.id)).toEqual(['evt0','evt1']);
  expect(updateMany.mock.calls[2]![0].where.id.in).toEqual(['evt0','evt1']);
});

it('continues the ordinary lane after contention without retrying a partial projection claim', async () => {
  const { poll, ids, updateMany } = mixedPage();
  updateMany.mockResolvedValue({ count: 1 });
  await poll();
  expect(ids()).toEqual([['first'], ['second']]);
  expect(updateMany).toHaveBeenCalledTimes(3);
});

it('releases only mixed projection leases after an uncertain send and retries on a later poll', async () => {
  const { poll, ids, updateMany, send, rows } = mixedPage();
  send.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('timeout'));
  await poll();
  expect(ids()).toEqual([['first'], ['evt0','evt1'], ['second']]);
  const release = updateMany.mock.calls[2]![0];
  expect(release.where.id.in).toEqual(['evt0', 'evt1']);
  expect(release.data).toMatchObject({ status: 'PENDING', error: 'Unconfirmed reminder batch' });
  rows.splice(2,1);
  rows.shift();
  for (const row of rows) row.error = release.data.error;
  await poll();
  expect(ids().slice(3)).toEqual([['evt0'], ['evt1']]);
});

it.each(['leased', 'same aggregate', 'prior failure'])('sends mixed rows individually on %s', async condition => {
  const { poll, ids, updateMany, rows } = mixedPage();
  if (condition === 'leased') {
    rows[1]!.status = 'PROCESSING';
    updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
  }
  if (condition === 'same aggregate') rows[2]!.aggregateId = rows[1]!.aggregateId;
  if (condition === 'prior failure') rows[1]!.error = 'timeout';
  await poll();
  expect(ids()).toEqual(condition === 'leased'
    ? [['first'], ['second']] : [['first'], ['evt0'], ['second'], ['evt1']]);
});
