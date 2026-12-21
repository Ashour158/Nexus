import type { DatabaseSync as NativeDatabase } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyncError, operationKey, versionChanged, type Capture, type QueueItem } from './model';
import { openQueue, type Database } from './queue';
import { crmSender } from './transport';

// Vite 5 strips the node: prefix from newer builtins during resolution.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
const scope = { tenantId: 'workspace-a', userId: 'seller' };
const note: Capture = { id: 'n1', entity: 'deal', entityId: 'deal1', createdAt: 100, kind: 'note', text: 'Reviewed pricing' };
const photo: Capture = {
  ...note, id: 'm2', kind: 'photo', fileSize: 3, mimeType: 'image/jpeg', uri: 'file:///docs/field-captures/m2.jpg',
};
const connection = { baseUrl: 'https://crm.example.test', token: 'test-only' };
const dbs: NativeDatabase[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

async function setup() {
  const native = new DatabaseSync(':memory:');
  dbs.push(native);
  const db: Database = {
    async execAsync(sql) { native.exec(sql); },
    async runAsync(sql, ...args) { return { changes: Number(native.prepare(sql).run(...args).changes) }; },
    async getFirstAsync<T>(sql: string, ...args: (number | string | null)[]) {
      return (native.prepare(sql).get(...args) ?? null) as T | null;
    },
    async getAllAsync<T>(sql: string, ...args: (number | string | null)[]) {
      return native.prepare(sql).all(...args) as T[];
    },
  };
  let time = 1000;
  const cleanup = vi.fn(async (_item: Capture) => {});
  const reopen = () => openQueue(db, cleanup, () => time);
  return { queue: await reopen(), reopen, advance: (ms: number) => { time += ms; }, cleanup };
}
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }));
const transport = (mock: (url: string, init: RequestInit) => Response | Promise<Response>) =>
  crmSender(connection, async () => 'YWJj', async (url, init) => mock(String(url), init!));

describe('durable capture queue on SQLite', () => {
  it('deduplicates a local ID, drains by time then ID and isolates workspace and user', async () => {
    const { queue, reopen } = await setup();
    const user = { ...scope, userId: 'other' };
    const tenant = { ...scope, tenantId: 'other' };
    await queue.enqueue(scope, note);
    const duplicate = { ...note, secret: 'must not persist' };
    await queue.enqueue(scope, duplicate);
    expect((await queue.listQueue(scope))[0]).not.toHaveProperty('secret');
    await expect(queue.enqueue(scope, { ...note, text: 'different' })).rejects.toThrow('already');
    await queue.enqueue(user, note);
    await queue.enqueue(tenant, note);
    await queue.enqueue(scope, { ...note, id: 'a' });
    await queue.enqueue(scope, { ...note, id: 'z', createdAt: 1 });
    const sent: string[] = [];
    const reopened = await reopen();
    await reopened.sync(scope, async (_s, item) => { sent.push(item.id); return item.id; });
    expect(sent).toEqual(['z', 'a', 'n1']);
    expect((await queue.listQueue(user))[0].status).toBe('queued');
    expect((await queue.listQueue(tenant))[0].status).toBe('queued');
    expect((await queue.listQueue(scope)).every(r => r.status === 'synced')).toBe(true);
    await expect(queue.retry(user, 'z')).rejects.toThrow();
  });

  it('keeps notes through a day offline, reconnects once and scrubs payloads', async () => {
    const { queue, advance, reopen } = await setup();
    await queue.enqueue(scope, note);
    const disconnected = transport(() => { throw new TypeError('Network request failed'); });
    for (let i = 0; i < 24; i++) {
      await queue.sync(scope, disconnected);
      advance(3600000);
    }
    const next = await reopen();
    expect((await next.listQueue(scope))[0]).toMatchObject({ attempts: 0, status: 'queued', text: note.text });
    const send = vi.fn(async () => 'saved');
    expect((await next.sync(scope, send)).synced).toBe(1);
    await next.sync(scope, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await next.listQueue(scope))[0]).toMatchObject({ text: '', entityId: '', remoteId: 'saved' });
    await next.enqueue(scope, photo);
    await next.resolveConflict(scope, photo.id, 'use-server');
    const rows = await next.listQueue(scope);
    expect(JSON.stringify(rows)).not.toContain('field-captures');
    expect(JSON.stringify(rows)).not.toContain(note.text);
    advance(7 * 86400000);
    expect(await next.listQueue(scope)).toEqual([]);
  });

  it('bounds and expires the assigned book by user and workspace', async () => {
    const { queue, advance, reopen } = await setup();
    await queue.remember(scope, Array.from({ length: 501 }, (_, i) => ({ id: String(i), name: 'Owner' })));
    const next = await reopen();
    expect(await next.book(scope)).toHaveLength(500);
    expect(await next.book({ ...scope, userId: 'other' })).toEqual([]);
    expect(await next.book({ ...scope, tenantId: 'other' })).toEqual([]);
    advance(86400000);
    expect(await next.book(scope)).toEqual([]);
  });

  it('serializes concurrent claims and fences an expired sender after a crash', async () => {
    const { queue, advance, reopen } = await setup();
    const other = await reopen();
    await queue.enqueue(scope, note);
    let release!: () => void;
    let started!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { started = resolve; });
    const first = queue.sync(scope, async () => { started(); await wait; return 'stale'; });
    await ready;
    const write = vi.fn(async () => 'current');
    expect((await other.sync(scope, write)).synced).toBe(0);
    advance(121000);
    await other.sync(scope, write);
    release();
    await first;
    expect(write).toHaveBeenCalledTimes(1);
    expect((await queue.listQueue(scope))[0].remoteId).toBe('current');
  });

  it('persists backoff and honors Retry-After without spending attempts offline between runs', async () => {
    const { queue, advance } = await setup();
    await queue.enqueue(scope, note);
    const throttled = transport(() => new Response('', { status: 429, headers: { 'Retry-After': '90' } }));
    await queue.sync(scope, throttled);
    const write = vi.fn(async () => 'note-id');
    advance(89999);
    await queue.sync(scope, write);
    expect(write).not.toHaveBeenCalled();
    expect((await queue.listQueue(scope))[0]).toMatchObject({ attempts: 1, nextAttemptAt: 91000 });
    advance(1);
    expect((await queue.sync(scope, write)).synced).toBe(1);
  });

  it('retains failed media, retries cleanup after a crash and only discards on explicit choice', async () => {
    const { queue, cleanup } = await setup();
    await queue.enqueue(scope, photo);
    await queue.sync(scope, async () => { throw new SyncError('Access denied', 'failed'); });
    expect(cleanup).not.toHaveBeenCalled();
    await queue.retry(scope, photo.id);
    cleanup.mockRejectedValueOnce(new Error('busy'));
    await queue.resolveConflict(scope, photo.id, 'use-server');
    const send = vi.fn(async () => 'x');
    await queue.sync(scope, send);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    expect((await queue.listQueue(scope))[0].status).toBe('discarded');
  });
});

describe('CRM reconciliation', () => {
  it('requires review of each new parent version before appending a note', async () => {
    expect(versionChanged('2026-05-01T10:00:00+01:00', '2026-05-01T09:00:00Z')).toBe(false);
    const { queue } = await setup();
    await queue.enqueue(scope, { ...note, baseUpdatedAt: '2026-01-01T00:00:00Z' });
    let day = 2;
    const writes: RequestInit[] = [];
    const send = transport((_url, init) => {
      if (init.method === 'GET') return ok({ id: 'deal1', updatedAt: '2026-01-0' + day + 'T00:00:00Z' });
      writes.push(init);
      return ok({ id: 'remote' });
    });
    for (; day <= 3; day++) {
      expect((await queue.sync(scope, send)).conflicts).toBe(1);
      await queue.resolveConflict(scope, note.id, 'keep-local');
    }
    day = 3;
    await queue.sync(scope, send);
    expect(writes).toHaveLength(1);
    expect(writes[0].credentials).toBe('omit');
    expect(writes[0].headers).toMatchObject({ 'Idempotency-Key': operationKey(note, 'note') });
    expect(JSON.parse(String(writes[0].body))).toMatchObject({ dealId: 'deal1' });
  });

  it('recovers a committed note after response loss using the marker and all pages', async () => {
    const { queue, advance } = await setup();
    await queue.enqueue(scope, note);
    const writes: string[] = [];
    const send = transport((url, init) => {
      if (url.endsWith('/deals/deal1')) return ok({ id: 'deal1' });
      if (init.method === 'POST') {
        writes.push(JSON.parse(String(init.body)).content);
        throw Error('timed out after commit');
      }
      if (url.includes('page=1')) return ok({ data: [], hasNextPage: true });
      return ok({ data: [{ id: 'record', content: writes[0], authorId: scope.userId, dealId: note.entityId }], hasNextPage: false });
    });
    await queue.sync(scope, send);
    advance(16000);
    await queue.sync(scope, send);
    expect(writes).toHaveLength(1);
    expect((await queue.listQueue(scope))[0]).toMatchObject({ status: 'synced', remoteId: 'record' });
  });

  it('blocks a blind second create when a previous write cannot be verified', async () => {
    const { queue, advance } = await setup();
    await queue.enqueue(scope, note);
    const write = vi.fn(() => new Response('', { status: 500 }));
    const send = transport((url, init) => init.method === 'POST' ? write() :
      url.endsWith('/deals/deal1') ? ok({ id: 'deal1' }) : ok({ data: [], hasNextPage: false }));
    await queue.sync(scope, send);
    advance(16000);
    expect((await queue.sync(scope, send)).conflicts).toBe(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each(['photo', 'voice'] as const)('resumes %s captions without sending the file twice', async kind => {
    const { queue, cleanup } = await setup();
    await queue.enqueue(scope, kind === 'photo' ? photo : { ...photo, kind, mimeType: 'audio/mp4', uri: 'file:///docs/field-captures/m2.m4a' });
    const files: object[] = [];
    let blocked = true;
    const send = transport((url, init) => {
      if (init.method === 'GET') return ok({ id: 'deal1' });
      if (url.endsWith('/attachments')) {
        files.push(JSON.parse(String(init.body)));
        return ok({ id: 'attachment' });
      }
      return blocked ? new Response('', { status: 403 }) : ok({ id: 'caption' });
    });
    await queue.sync(scope, send);
    expect(cleanup).not.toHaveBeenCalled();
    blocked = false;
    await queue.retry(scope, photo.id);
    await queue.sync(scope, send);
    expect(files).toEqual([expect.objectContaining({ contentBase64: 'YWJj', fileSize: 3 })]);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect((await queue.listQueue(scope))[0].remoteId).toBe('attachment');
  });

  it.each(['lead', 'contact', 'none'])('captures a provisional prospect and links one visit after match review (%s)', async match => {
    const { queue, reopen } = await setup();
    const prospect = { firstName: 'Ali', lastName: 'A', email: 'ali@example.test' };
    const item: Capture = { ...note, kind: 'visit', entity: 'lead', prospect };
    await queue.enqueue(scope, item);
    const next = await reopen();
    const posts: string[] = [];
    const send = transport((url, init) => {
      const path = new URL(url).pathname.replace('/api/v1', '');
      if (init.method === 'GET' && url.includes('?')) return ok({ data: path === '/' + match + 's'
        ? [{ ...prospect, id: 'existing', tenantId: scope.tenantId, updatedAt: 'v1' }] : [] });
      if (init.method === 'GET') return ok({ id: match === 'none' ? 'created' : 'existing', ownerId: scope.userId, updatedAt: 'v1' });
      posts.push(path);
      if (path === '/activities') {
        const link = match === 'contact' ? 'contactId' : 'leadId';
        expect(JSON.parse(String(init.body))).toMatchObject({ [link]: match === 'none' ? 'created' : 'existing', description: note.text });
      }
      return ok({ id: path === '/leads' ? 'created' : 'visit1' });
    });
    if (match !== 'none') {
      expect((await next.sync(scope, send)).conflicts).toBe(1);
      expect(posts).toHaveLength(0);
      const row = (await next.listQueue(scope))[0];
      expect(row.match).toMatchObject({ id: 'existing', entity: match });
      await expect(next.resolveConflict(scope, item.id, 'keep-local', 'stale')).rejects.toThrow();
      await next.resolveConflict(scope, item.id, 'keep-local', row.match?.id);
    }
    expect((await next.sync(scope, send)).synced).toBe(1);
    await next.sync(scope, send);
    expect(posts).toEqual([...(match === 'none' ? ['/leads'] : []), '/activities', '/activities/visit1/complete']);
    expect(JSON.stringify(await next.listQueue(scope))).not.toContain(prospect.email);
  });

  it('records a completed meeting and preserves visit time and marker', async () => {
    const { queue } = await setup();
    await queue.enqueue(scope, { ...note, kind: 'visit' });
    const calls: { url: string; data: unknown }[] = [];
    await queue.sync(scope, transport((url, init) => {
      if (init.method === 'GET') return ok({ id: 'deal1' });
      calls.push({ url, data: JSON.parse(String(init.body)) });
      return ok({ id: 'meeting' });
    }));
    expect(calls[0]).toMatchObject({ data: { type: 'MEETING', ownerId: scope.userId, dealId: note.entityId,
      customFields: { fieldCaptureId: note.id }, startDate: new Date(note.createdAt).toISOString() } });
    expect(calls[1].url).toMatch(/activities\/meeting\/complete$/);
    expect((await queue.listQueue(scope))[0]).toMatchObject<Partial<QueueItem>>({ remoteId: 'meeting', status: 'synced' });
  });
});

describe('assigned books and offline deal changes', () => {
  const edit: Capture = { ...note, kind: 'deal-edit', stageId: 'review', expectedCloseDate: '2027-01-31',
    baseUpdatedAt: '2026-12-01T00:00:00Z' };
  const original = { id: edit.entityId, status: 'OPEN', updatedAt: edit.baseUpdatedAt, version: 4 };

  it.each(['seller', 'other'])('retains lead-only visits through restart and repeated sync with owner %s', async ownerId => {
    const { queue, reopen } = await setup();
    const version = new Date(0).toISOString();
    await queue.rememberVisits(scope, [{ id: 'm', title: 'Intro', at: 100000, kind: 'lead', target: 'l1' }]);
    await queue.remember(scope, [{ id: 'l1', name: 'Amina', version }], 'lead');
    await queue.enqueue(scope, { ...note, entity: 'lead', entityId: 'l1', baseUpdatedAt: version });
    const next = await reopen();
    expect((await next.readiness(scope))?.visits[0]).toMatchObject({ issue: '', changes: 1, item: { name: 'Amina' } });
    const posts: string[] = [];
    const send = transport((url, init) => {
      if (init.method === 'GET') return ok({ id: 'l1', ownerId, updatedAt: version });
      posts.push(new URL(url).pathname);
      expect(JSON.parse(String(init.body))).toMatchObject({ leadId: 'l1' });
      return ok({ id: 'note1' });
    });
    await next.sync(scope, send);
    await next.sync(scope, send);
    expect(posts).toEqual(ownerId === scope.userId ? ['/api/v1/notes'] : []);
    expect((await next.listQueue(scope))[0]).toMatchObject({ status: ownerId === scope.userId ? 'synced' : 'conflict' });
  });

  it('rechecks visit readiness after reassignment and expiry without discarding an unsynced note', async () => {
    const { queue, reopen, advance } = await setup();
    await queue.rememberVisits(scope, [{ id: 'm', title: 'Review', at: 100000, kind: 'deal', target: note.entityId }]);
    await queue.remember(scope, [{ id: note.entityId, name: 'Quote', version: 'v1' }], 'deal');
    await queue.enqueue(scope, note);
    const next = await reopen();
    expect(await next.readiness(scope)).toMatchObject({ refreshed: 1000, visits: [{ issue: '', changes: 1 }] });
    expect(await next.readiness({ ...scope, userId: 'other' })).toBeNull();
    await next.remember(scope, [], 'deal');
    expect((await next.readiness(scope))?.visits[0].issue).toMatch(/reassigned/);
    advance(86400001);
    expect(await next.readiness(scope)).toBeNull();
    expect(await next.listQueue(scope)).toHaveLength(1);
  });

  it('isolates up to 500 records per kind and keeps stage names for offline lookup', async () => {
    const { queue, reopen, advance } = await setup();
    const rows = Array.from({ length: 503 }, (_, i) => ({ id: String(i), name: 'Item ' + i, token: 'secret' }));
    await queue.remember(scope, rows, 'account');
    await queue.remember(scope, rows.map(entry => ({ ...entry, stages: [{ id: 'a', name: 'Proposal' }] })), 'deal');
    const db = await reopen();
    expect(await db.book(scope, 'deal')).toHaveLength(500);
    expect((await db.book(scope, 'deal'))[0]).toEqual({ id: '0', name: 'Item 0', stages: [{ id: 'a', name: 'Proposal' }] });
    expect(await db.book(scope, 'account')).toHaveLength(500);
    expect(await db.book({ ...scope, userId: 'different' }, 'deal')).toHaveLength(0);
    expect(await db.book({ ...scope, tenantId: 'different' }, 'account')).toHaveLength(0);
    advance(86_400_001);
    expect(await db.book(scope, 'deal')).toHaveLength(0);
  });

  it('recovers a saved PATCH after an offline restart and lost acknowledgement', async () => {
    const { queue, reopen } = await setup();
    await queue.enqueue(scope, edit);
    await queue.sync(scope, transport(() => { throw new TypeError('offline'); }));
    const resumed = await reopen();
    let patches = 0;
    await resumed.sync(scope, transport((url, init) => {
      if (init.method === 'GET') return ok(original);
      expect(url).toMatch(/deals\/deal1$/);
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(String(init.body))).toEqual({ stageId: 'review', expectedCloseDate: '2027-01-31T00:00:00.000Z', version: 4 });
      patches++;
      throw new TypeError('lost receipt');
    }));
    const result = await queue.sync(scope, transport((_url, init) => {
      if (init.method !== 'GET') patches++;
      return ok({ ...original, stageId: 'review', expectedCloseDate: '2027-01-31T00:00:00Z', version: 5, updatedAt: '2026-12-02T00:00:00Z' });
    }));
    expect(result.synced).toBe(1);
    expect(patches).toBe(1);
  });

  it('rejects invalid dates, requires review on conflict, and supports clearing a date', async () => {
    const { queue } = await setup();
    await expect(queue.enqueue(scope, { ...edit, expectedCloseDate: '2027-02-29' })).rejects.toThrow();
    await queue.enqueue(scope, { ...edit, stageId: undefined, expectedCloseDate: null });
    const newer = { ...original, updatedAt: '2026-12-03T00:00:00Z', expectedCloseDate: '2026-12-31' };
    const result = await queue.sync(scope, transport(() => ok(newer)));
    expect(result.conflicts).toBe(1);
    await queue.resolveConflict(scope, edit.id, 'keep-local');
    expect((await queue.sync(scope, transport((_url, init) => {
      if (init.method === 'PATCH') expect(JSON.parse(String(init.body))).toEqual({ version: 4, expectedCloseDate: null });
      return ok(newer);
    }))).synced).toBe(1);
  });
});

it('scopes offline pins to assigned records, preserves expiry and keeps unsent work on logout', async () => {
  const { queue, reopen, advance } = await setup();
  const other = { ...scope, userId: 'other' };
  const rows = [{ id: 'a', name: 'First' }, { id: 'b', name: 'Second' }];
  await queue.remember(scope, rows, 'deal');
  await queue.remember(other, rows, 'deal');
  await queue.pin(scope, 'deal', 'b', true);
  expect((await (await reopen()).book(scope, 'deal'))[0]).toMatchObject({ id: 'b', pinned: true });
  expect((await queue.book(other, 'deal'))[0].id).toBe('a');
  await queue.remember(scope, [rows[0]], 'deal');
  await expect(queue.pin(scope, 'deal', 'b', true)).rejects.toThrow('Refresh');
  await queue.remember(scope, rows, 'deal');
  expect((await queue.book(scope, 'deal'))[0].id).toBe('a');
  await queue.enqueue(scope, note);
  await queue.clearAssignments(scope);
  expect(await queue.book(scope, 'deal')).toHaveLength(0);
  expect(await queue.listQueue(scope)).toHaveLength(1);
  expect(await queue.book(other, 'deal')).toHaveLength(2);
  await queue.pin(other, 'deal', 'b', true);
  advance(86400001);
  expect(await queue.book(other, 'deal')).toHaveLength(0);
});
