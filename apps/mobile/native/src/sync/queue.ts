import type { Visit } from './visits';
import { assertCapture, retryAt, SyncError } from './model';
import type { Capture, Progress, QueueItem, Resolution, Scope, Sender } from './model';

type Bind = string | number | null;
export interface Database {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...values: Bind[]): Promise<{ changes: number }>;
  getFirstAsync<T>(sql: string, ...values: Bind[]): Promise<T | null>;
  getAllAsync<T>(sql: string, ...values: Bind[]): Promise<T[]>;
}

// Keep only receipt IDs for seven days of reconciliation. Pending entries
// remain until acknowledged or discarded by the signed-in user.
const RECEIPT_TTL = 7 * 86_400_000;
const BOOK_TTL = 86_400_000;
export type Stage = { id: string; name: string };
export type BookEntry = { id: string; pinned?: boolean; name: string; version?: string;
  stageId?: string; expectedCloseDate?: string | null; pipelineId?: string; stages?: Stage[] };
export type BookKind = 'account' | 'deal' | 'contact' | 'lead';
const LEASE = 120_000;
const MATCH = 'tenantId = ? AND userId = ?';
const BY_ID = MATCH + ' AND id = ?';
const CLAIM = BY_ID + " AND status = 'sending' AND generation = ?";
type Row = Pick<QueueItem, 'id' | 'status' | 'attempts' | 'lastError' | 'nextAttemptAt' | 'remoteId'> & {
  payload: string;
  progress: string;
  generation: number;
  serverVersion: string | null;
};

function principal(scope: Scope) {
  if (!scope.tenantId?.trim() || !scope.userId?.trim()) throw new Error('A signed-in workspace is required.');
  return [scope.tenantId, scope.userId];
}

function unpack(row: Row): QueueItem {
  const { status, attempts, lastError, nextAttemptAt, remoteId } = row;
  return { ...JSON.parse(row.payload) as Capture, match: (JSON.parse(row.progress) as Progress).match, status, attempts, lastError, nextAttemptAt, remoteId };
}

export async function openQueue(
  db: Database,
  removeMedia: (item: Capture) => Promise<void>,
  now: () => number = Date.now,
) {
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS assigned_contacts (
      tenantId TEXT NOT NULL, userId TEXT NOT NULL, expires INTEGER NOT NULL, entries TEXT NOT NULL,
      PRIMARY KEY (tenantId, userId)
    );
    CREATE TABLE IF NOT EXISTS assigned_records (
      tenantId TEXT NOT NULL, userId TEXT NOT NULL, kind TEXT NOT NULL, expires INTEGER NOT NULL, entries TEXT NOT NULL,
      PRIMARY KEY (tenantId, userId, kind)
    );
    CREATE TABLE IF NOT EXISTS field_visits (
      tenantId TEXT NOT NULL, userId TEXT NOT NULL, expires INTEGER NOT NULL, entries TEXT NOT NULL,
      PRIMARY KEY (tenantId,userId)
    );
    CREATE TABLE IF NOT EXISTS field_pins (
      tenantId TEXT NOT NULL, userId TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
      PRIMARY KEY (tenantId,userId,kind,id)
    );
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS field_queue (
      tenantId TEXT NOT NULL, userId TEXT NOT NULL, id TEXT NOT NULL,
      createdAt INTEGER NOT NULL, payload TEXT NOT NULL, progress TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      generation INTEGER NOT NULL DEFAULT 0, nextAttemptAt INTEGER NOT NULL DEFAULT 0,
      lastError TEXT, remoteId TEXT, serverVersion TEXT, cleanup INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tenantId, userId, id)
    );
    CREATE INDEX IF NOT EXISTS field_due ON field_queue (tenantId, userId, status, nextAttemptAt);
  `);

  async function remember(scope: Scope, entries: BookEntry[], kind: BookKind = 'contact') {
    // New authoritative assignment lists invalidate pins on reassigned rows.
    await db.runAsync('DELETE FROM field_pins WHERE ' + MATCH + ' AND kind=? AND id NOT IN (SELECT value FROM json_each(?))',
      ...principal(scope), kind, JSON.stringify(entries.slice(0, 500).map(item => item.id)));
    if (kind !== 'contact') {
      const slim = JSON.stringify(entries.slice(0, 500), ['id', 'name', 'version', 'stageId', 'expectedCloseDate', 'pipelineId', 'stages']);
      await db.runAsync('INSERT OR REPLACE INTO assigned_records (tenantId,userId,kind,expires,entries) VALUES (?,?,?,?,?)',
        ...principal(scope), kind, now() + BOOK_TTL, slim);
      return;
    }
    const slim = entries.slice(0, 500).map(({ id, name, version }) => ({ id, name, version }));
    await db.runAsync('INSERT OR REPLACE INTO assigned_contacts (tenantId,userId,expires,entries) VALUES (?,?,?,?)',
      ...principal(scope), now() + BOOK_TTL, JSON.stringify(slim));
  }

  async function cached(scope: Scope, kind: BookKind): Promise<BookEntry[]> {
    await db.runAsync('DELETE FROM assigned_records WHERE expires <= ?', now());
    if (kind !== 'contact') {
      const row = await db.getFirstAsync<{ entries: string }>('SELECT entries FROM assigned_records WHERE ' + MATCH + ' AND kind=?', ...principal(scope), kind);
      return row ? JSON.parse(row.entries) : [];
    }
    await db.runAsync('DELETE FROM assigned_contacts WHERE expires <= ?', now());
    const row = await db.getFirstAsync<{ entries: string }>('SELECT entries FROM assigned_contacts WHERE ' + MATCH, ...principal(scope));
    return row ? JSON.parse(row.entries) : [];
  }

  async function book(scope: Scope, kind: BookKind = 'contact'): Promise<BookEntry[]> {
    const records = await cached(scope, kind);
    const pins = await db.getAllAsync<{ id: string }>('SELECT id FROM field_pins WHERE ' + MATCH + ' AND kind=?', ...principal(scope), kind);
    const pinned = new Set(pins.map(row => row.id));
    return records.map(row => pinned.has(row.id) ? { ...row, pinned: true } : row)
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  }

  async function pin(scope: Scope, kind: BookKind, id: string, enabled: boolean) {
    if (enabled) {
      if (!(await cached(scope, kind)).some(entry => entry.id === id)) throw Error('Refresh assigned records before pinning.');
      await db.runAsync('INSERT OR IGNORE INTO field_pins (tenantId,userId,kind,id) VALUES (?,?,?,?)', ...principal(scope), kind, id);
    } else {
      await db.runAsync('DELETE FROM field_pins WHERE ' + MATCH + ' AND kind=? AND id=?', ...principal(scope), kind, id);
    }
    return book(scope, kind);
  }

  async function rememberVisits(scope: Scope, visits: Visit[]) {
    const entries = JSON.stringify(visits, ['id','at','title','kind','target']);
    await db.runAsync('INSERT OR REPLACE INTO field_visits (tenantId,userId,expires,entries) VALUES (?,?,?,?)',
      ...principal(scope), now() + BOOK_TTL, entries);
  }

  async function readiness(scope: Scope) {
    await db.runAsync('DELETE FROM field_visits WHERE expires <= ?', now());
    const data = await db.getFirstAsync<{ entries: string; expires: number }>(
      'SELECT entries,expires FROM field_visits WHERE ' + MATCH, ...principal(scope));
    if (!data) return null;
    const visits = JSON.parse(data.entries) as Visit[];
    const pending = (await listQueue(scope)).filter(r => !['synced', 'discarded'].includes(r.status));
    const contacts = await book(scope, 'contact');
    const accounts = await book(scope, 'account');
    const deals = await book(scope, 'deal');
    const books = { contact: contacts, account: accounts, deal: deals, lead: await book(scope, 'lead') };
    return { refreshed: data.expires - BOOK_TTL, visits: visits.filter(v => v.at >= now()).map(v => {
      const item = v.kind && books[v.kind].find(item => item.id === v.target);
      const changes = pending.filter(r => r.entity === v.kind && r.entityId === v.target);
      const issue = !v.target ? 'No linked account, deal, contact or lead' :
        !item ? 'Record unavailable or reassigned' : !item.version || item.name === 'Untitled' ? 'Missing name or version' :
        changes.some(c => c.status === 'conflict' || c.status === 'failed') ? 'Review sync queue' : '';
      return { ...v, item, issue, changes: changes.length };
    }) };
  }

  async function clearAssignments(scope: Scope) {
    for (const table of ['assigned_records', 'assigned_contacts', 'field_pins', 'field_visits']) {
      await db.runAsync('DELETE FROM ' + table + ' WHERE ' + MATCH, ...principal(scope));
    }
  }

  async function enqueue(scope: Scope, capture: Capture) {
    assertCapture(capture);
    const key = [...principal(scope), capture.id];
    // Keep the persisted shape stable across callers and exclude runtime
    // session details if a caller spreads extra properties into the object.
    const payload = JSON.stringify(capture, [
      'id', 'kind', 'entity', 'entityId', 'createdAt', 'text', 'uri',
      'stageId', 'expectedCloseDate', 'recordName', 'prospect', 'firstName', 'lastName', 'email', 'mimeType', 'fileName', 'fileSize', 'baseUpdatedAt',
    ]);
    const inserted = await db.runAsync(`INSERT INTO field_queue (tenantId, userId, id, createdAt, payload)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenantId, userId, id) DO NOTHING`, ...key, capture.createdAt, payload);
    if (!inserted.changes) {
      const row = await db.getFirstAsync<Row>('SELECT * FROM field_queue WHERE ' + BY_ID, ...key);
      if (row?.status === 'synced' || row?.status === 'discarded') return;
      if (row?.payload !== payload) throw new Error('A different capture already has this ID.');
    }
  }

  // Terminal status and cleanup intent commit together. A crash can only delay
  // deletion of an acknowledged file, never remove an unsent attachment.
  async function cleanup(scope: Scope) {
    const key = principal(scope);
    await db.runAsync("DELETE FROM field_queue WHERE " + MATCH +
      " AND status IN ('synced','discarded') AND cleanup=0 AND nextAttemptAt > 0 AND nextAttemptAt <= ?", ...key, now());
    const rows = await db.getAllAsync<Row>("SELECT * FROM field_queue WHERE " + MATCH +
      " AND (cleanup = 1 OR (status IN ('synced','discarded') AND nextAttemptAt=0))", ...key);
    for (const row of rows) {
      try {
        const item = unpack(row);
        // The native file remover rebuilds the path from kind and ID.
        const receipt = JSON.stringify({ id: item.id, kind: item.kind, entity: item.entity, createdAt: item.createdAt, entityId: '', text: '' });
        await db.runAsync("UPDATE field_queue SET payload=?, progress='{}', serverVersion=NULL, nextAttemptAt=? WHERE " + BY_ID,
          receipt, now() + RECEIPT_TTL, ...key, row.id);
        if (item.kind === 'photo' || item.kind === 'voice') await removeMedia(item);
        await db.runAsync('UPDATE field_queue SET cleanup = 0 WHERE ' + BY_ID, ...key, row.id);
      } catch {
        // Retain cleanup intent for the next foreground or background sync.
      }
    }
  }

  async function listQueue(scope: Scope) {
    await cleanup(scope);
    const rows = await db.getAllAsync<Row>('SELECT * FROM field_queue WHERE ' + MATCH +
      ' ORDER BY createdAt DESC, id DESC', ...principal(scope));
    return rows.map(unpack);
  }

  async function resolveConflict(scope: Scope, id: string, decision: Resolution, reviewedId?: string) {
    const key = [...principal(scope), id];
    if (decision === 'use-server') {
      const result = await db.runAsync(`UPDATE field_queue SET status='discarded', cleanup=1, lastError=NULL
        WHERE ${BY_ID} AND status IN ('queued','failed','conflict')`, ...key);
      if (!result.changes) throw new Error('This capture has already changed. Refresh to continue.');
      await cleanup(scope);
      return;
    }
    const row = await db.getFirstAsync<Row>(`SELECT * FROM field_queue WHERE ${BY_ID} AND status='conflict'`, ...key);
    if (!row) throw new Error('This conflict has already been handled.');
    const progress: Progress = JSON.parse(row.progress);
    if (progress.match?.id !== reviewedId) throw new Error('Refresh the match before linking.');
    delete progress.uncertain;
    const capture: Capture = JSON.parse(row.payload);
    if (progress.match) {
      capture.entity = progress.match.entity;
      capture.entityId = progress.match.id;
      capture.baseUpdatedAt = progress.match.version;
      delete capture.prospect;
      delete progress.match;
    } else if (row.serverVersion) capture.baseUpdatedAt = row.serverVersion;
    // The resolution covers only the version the user reviewed. Any newer
    // parent version raises a new conflict before appending another record.
    const updated = await db.runAsync(`UPDATE field_queue SET payload=?, progress=?, status='queued',
      attempts=0, nextAttemptAt=0, lastError=NULL, serverVersion=NULL
      WHERE ${BY_ID} AND status='conflict' AND generation=?`,
      JSON.stringify(capture), JSON.stringify(progress), ...key, row.generation);
    if (!updated.changes) throw new Error('This conflict has already been handled.');
  }

  async function retry(scope: Scope, id: string) {
    const result = await db.runAsync(`UPDATE field_queue SET status='queued', nextAttemptAt=0, attempts=0,
      lastError=NULL WHERE ${BY_ID} AND status IN ('failed','queued')`, ...principal(scope), id);
    if (!result.changes) throw new Error('Only pending or failed captures can be retried.');
  }

  async function sync(scope: Scope, send: Sender, maxItems = 20) {
    const result = { synced: 0, failed: 0, conflicts: 0 };
    const key = principal(scope);
    await cleanup(scope);
    for (let i = 0; i < maxItems; i++) {
      const time = now();
      // One conditional statement serializes claims even across independent
      // SQLite connections. A generation fences off an expired worker.
      const row = await db.getFirstAsync<Row>(`UPDATE field_queue SET status='sending',
        attempts=attempts+1, generation=generation+1, nextAttemptAt=?
        WHERE rowid = (
          SELECT rowid FROM field_queue WHERE ${MATCH} AND status IN ('queued','sending') AND nextAttemptAt<=?
          AND NOT EXISTS (SELECT 1 FROM field_queue WHERE ${MATCH} AND status='sending' AND nextAttemptAt>?)
          ORDER BY createdAt, id LIMIT 1
        ) RETURNING *`, time + LEASE, ...key, time, ...key, time);
      if (!row) break;
      const claim = [...key, row.id, row.generation];
      const save = async (state: Progress) => {
        const saved = await db.runAsync(`UPDATE field_queue SET progress=?, nextAttemptAt=? WHERE ${CLAIM}`,
          JSON.stringify(state), now() + LEASE, ...claim);
        if (!saved.changes) throw new Error('Capture lease expired.');
      };
      try {
        const remote = await send(scope, unpack(row), JSON.parse(row.progress), save);
        if (!remote) throw new Error('Missing receipt.');
        const done = await db.runAsync(`UPDATE field_queue SET status='synced', remoteId=?, lastError=NULL,
          nextAttemptAt=0, cleanup=1 WHERE ${CLAIM}`, remote, ...claim);
        if (done.changes) result.synced++;
      } catch (error) {
        const problem = error instanceof SyncError ? error : new SyncError('Waiting for a connection.', 'offline');
        const paused = problem.category === 'offline' || problem.category === 'auth';
        const status = problem.category === 'conflict' ? 'conflict'
          : problem.category === 'failed' || (row.attempts >= 6 && !paused) ? 'failed' : 'queued';
        const due = paused ? 0 : status === 'queued' ? retryAt(now(), row.attempts, problem.retryAfterMs) : 0;
        const updated = await db.runAsync(`UPDATE field_queue SET status=?, lastError=?, nextAttemptAt=?,
          attempts=attempts-?, serverVersion=? WHERE ${CLAIM}`, status, problem.message, due, paused ? 1 : 0, problem.serverVersion ?? null, ...claim);
        if (!updated.changes) break;
        if (status === 'conflict') result.conflicts++;
        else result.failed++;
        if (paused || problem.category === 'retry') break;
      }
    }
    await cleanup(scope);
    return result;
  }

  return { remember, rememberVisits, readiness, book, pin, clearAssignments, enqueue, listQueue, resolveConflict, retry, sync };
}
