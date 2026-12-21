import { openDatabaseAsync } from 'expo-sqlite';
import { File, Paths } from 'expo-file-system';
import { MAX_FILE_BYTES, SyncError } from './model';
import type { Capture, Resolution, Scope } from './model';
import type { ApiClient } from '../api';
import { loadVisits } from './visits';
import { loadAssigned } from './assigned';
import { openQueue, type BookKind } from './queue';
import { crmSender } from './transport';
import type { Connection } from './transport';

export { MAX_FILE_BYTES, MAX_TEXT_LENGTH } from './model';
export type { Capture, QueueItem, Scope, Resolution } from './model';

function mediaFile(item: Capture) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(item.id) || !['photo', 'voice'].includes(item.kind)) {
    throw new SyncError('Invalid local attachment reference.', 'failed');
  }
  // Never open or delete a caller-supplied path. On iOS the app container
  // path can change between launches, so rebuild it from the stable file ID.
  return new File(Paths.document, 'field-captures', item.id + (item.kind === 'photo' ? '.jpg' : '.m4a'));
}

async function readBase64(item: Capture) {
  const file = mediaFile(item);
  if (!file.exists || !file.size || file.size !== item.fileSize || file.size > MAX_FILE_BYTES) {
    throw new SyncError('The saved file is missing or has changed. Capture it again.', 'failed');
  }
  return file.base64();
}

let ready: ReturnType<typeof openQueue> | undefined;
function queue() {
  ready ??= openDatabaseAsync('nexus-field-v1.db')
    .then(db => openQueue(db, async item => {
      const file = mediaFile(item);
      if (file.exists) await file.delete();
    }))
    .catch(error => { ready = undefined; throw error; });
  return ready;
}

export async function assigned(scope: Scope, kind: BookKind = 'contact') {
  return (await queue()).book(scope, kind);
}
export async function clearAssignments(scope: Scope) {
  await (await queue()).clearAssignments(scope);
}

export async function pinAssigned(scope: Scope, kind: BookKind, id: string, enabled: boolean) {
  return (await queue()).pin(scope, kind, id, enabled);
}

export async function cacheAssigned(scope: Scope, api: ApiClient, current: () => boolean) {
  // Independent refreshes preserve the last working book when one service is unavailable.
  const visits = await loadVisits(api, scope).catch(() => null);
  const results = await Promise.allSettled((['contact', 'account', 'deal', 'lead'] as const).map(async kind => {
    const ids = (visits ?? []).flatMap(v => v.kind === kind && v.target ? [v.target] : []);
    if (kind === 'lead' && !visits) throw Error('Missing lead visit list');
    const rows = kind === 'lead' && !ids.length ? [] : await loadAssigned(api, scope, kind, ids);
    const cached = kind === 'lead' ? rows.filter(row => ids.includes(row.id)) : rows;
    const store = await queue();
    if (current()) await store.remember(scope, cached, kind);
    return kind + 's ' + cached.length + (cached.length === 500 ? ' (limit reached)' : '');
  }));
  // Only certify a manifest after every source has refreshed. An older
  // snapshot remains available offline, with its original age and expiry.
  if (visits && results.every(r => r.status === 'fulfilled')) {
    const store = await queue();
    if (current()) await store.rememberVisits(scope, visits);
    results.push({ status: 'fulfilled', value: visits.length + ' upcoming meetings' });
  } else results.push({ status: 'rejected', reason: 'Refresh incomplete' });
  return results;
}

export async function visitReadiness(scope: Scope) {
  return (await queue()).readiness(scope);
}

export async function enqueue(scope: Scope, capture: Capture) {
  await (await queue()).enqueue(scope, capture);
}
export async function listQueue(scope: Scope) {
  return (await queue()).listQueue(scope);
}
export async function retry(scope: Scope, id: string) {
  await (await queue()).retry(scope, id);
}
export async function resolveConflict(scope: Scope, id: string, choice: Resolution, reviewedId?: string) {
  await (await queue()).resolveConflict(scope, id, choice, reviewedId);
}
export async function syncQueue(scope: Scope, connection: Connection) {
  if (!connection.token.trim()) throw new Error('Sign in to sync.');
  return (await queue()).sync(scope, crmSender(connection, readBase64));
}
