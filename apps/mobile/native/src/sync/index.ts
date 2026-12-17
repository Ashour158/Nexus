import { openDatabaseAsync } from 'expo-sqlite';
import { File, Paths } from 'expo-file-system';
import { MAX_FILE_BYTES, SyncError } from './model';
import type { Capture, Resolution, Scope } from './model';
import { openQueue } from './queue';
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

export async function assigned(scope: Scope) {
  return (await queue()).book(scope);
}
export async function cacheAssigned(scope: Scope, payload: { data?: { data?: {
  id: string; tenantId?: string; ownerId: string; firstName: string; lastName: string; updatedAt?: string;
}[] } }) {
  const rows = payload?.data?.data;
  if (!Array.isArray(rows)) return;
  await (await queue()).remember(scope, rows
    .filter(row => row.ownerId === scope.userId && (!row.tenantId || row.tenantId === scope.tenantId))
    .map(row => ({ id: row.id, name: [row.firstName, row.lastName].filter(Boolean).join(' '), version: row.updatedAt })));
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
