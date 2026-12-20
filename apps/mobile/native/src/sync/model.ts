export const MAX_FILE_BYTES = 750_000;
export const MAX_TEXT_LENGTH = 4_800;

export type Scope = { tenantId: string; userId: string };
export interface Capture {
  id: string;
  kind: 'visit' | 'note' | 'photo' | 'voice' | 'deal-edit';
  stageId?: string;
  expectedCloseDate?: string | null;
  recordName?: string;
  entity: 'account' | 'deal' | 'contact' | 'lead';
  prospect?: { firstName: string; lastName: string; email: string };
  entityId: string;
  createdAt: number;
  text: string;
  uri?: string;
  mimeType?: string;
  fileName?: string;
  fileSize?: number;
  baseUpdatedAt?: string;
}
export type Match = { id: string; entity: 'lead' | 'contact'; label: string; version?: string };
export type QueueItem = Capture & {
  match?: Match;
  status: 'queued' | 'sending' | 'conflict' | 'failed' | 'synced' | 'discarded';
  attempts: number;
  lastError: string | null;
  nextAttemptAt: number;
  remoteId: string | null;
};
export type Operation = 'lead' | 'visit' | 'complete' | 'note' | 'attachment' | 'deal-edit';
export type Progress = Partial<Record<Operation, string>> & { uncertain?: Operation; match?: Match };
export type Checkpoint = (progress: Progress) => Promise<void>;
export type Sender = (scope: Scope, item: QueueItem, progress: Progress, save: Checkpoint) => Promise<string>;
export type Resolution = 'keep-local' | 'use-server';

export class SyncError extends Error {
  constructor(
    message: string,
    readonly category: 'offline' | 'retry' | 'failed' | 'conflict' | 'auth',
    readonly serverVersion?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export function versionChanged(original?: string, current?: string) {
  if (!original || original === current) return false;
  return !current || Date.parse(original) !== Date.parse(current);
}

export function assertCapture(item: Capture) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(item.id) || !/^[a-zA-Z0-9_-]{1,128}$/.test(item.entityId) ||
      !['visit', 'note', 'photo', 'voice', 'deal-edit'].includes(item.kind) || !['account', 'contact', 'deal', 'lead'].includes(item.entity) ||
      !Number.isSafeInteger(item.createdAt) || !Number.isFinite(new Date(item.createdAt).getTime())) {
    throw new Error('Missing or invalid capture information.');
  }
  if (item.kind === 'deal-edit') {
    if (item.entity !== 'deal' || !item.baseUpdatedAt || !Number.isFinite(Date.parse(item.baseUpdatedAt)) ||
        (item.stageId === undefined && item.expectedCloseDate === undefined) ||
        (item.stageId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(item.stageId)) ||
        (item.expectedCloseDate != null && !validCloseDate(item.expectedCloseDate))) {
      throw new Error('Check the deal stage and close date.');
    }
  }
  if (item.prospect && (item.entity !== 'lead' || item.kind !== 'visit' ||
      !item.prospect.firstName.trim() || !item.prospect.lastName.trim() ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item.prospect.email))) {
    throw new Error('Enter the prospect name and email for a field visit.');
  }
  if (item.text.length > MAX_TEXT_LENGTH || (item.kind === 'note' && !item.text.trim())) {
    throw new Error('Check the note length.');
  }
  if (item.kind === 'photo' || item.kind === 'voice') {
    const ext = item.kind === 'photo' ? 'jpg' : 'm4a';
    if (!item.uri?.endsWith('/field-captures/' + item.id + '.' + ext) ||
        item.mimeType !== (item.kind === 'photo' ? 'image/jpeg' : 'audio/mp4') ||
        !item.fileSize || !Number.isSafeInteger(item.fileSize) || item.fileSize < 1 || item.fileSize > MAX_FILE_BYTES) {
      throw new Error('Check the saved media file and size.');
    }
  }
}

export function retryAt(now: number, attempts: number, minimum = 0) {
  return now + Math.max(minimum, Math.min(900_000, 15_000 * 2 ** Math.min(attempts - 1, 6)));
}

export function operationKey(item: Capture, step: Operation) {
  return 'nexus-field-' + item.id + '-' + step;
}

export function validCloseDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}
