import { operationKey, SyncError, versionChanged } from './model';
import type { Capture, Operation, Sender } from './model';

export type Connection = { baseUrl: string; token: string };
type RecordData = Record<string, unknown>;
const isRecord = (value: unknown): value is RecordData =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function apiError(response: Response) {
  const status = response.status;
  if (status === 401) return new SyncError('Sign in again to sync this workspace.', 'auth');
  if (status === 403) return new SyncError('You need permission to save to this record.', 'failed');
  if (status === 404 || status === 410) return new SyncError('The record is no longer available.', 'conflict');
  if (status === 409 || status === 412) return new SyncError('The server record changed. Review this entry.', 'conflict');
  if (status === 429) {
    const delay = Number(response.headers.get('Retry-After'));
    return new SyncError('The server is busy. Will retry.', 'retry', undefined,
      Number.isFinite(delay) ? Math.min(86_400, Math.max(0, delay)) * 1000 : undefined);
  }
  if (status >= 500 || status === 408) return new SyncError('The server is unavailable. Will retry.', 'retry');
  return new SyncError('The server rejected this capture (' + status + '). Check the record.', 'failed');
}

function receiptId(row: unknown): string {
  if (!isRecord(row) || typeof row.id !== 'string' || !row.id) {
    throw new SyncError('The server could not confirm this change.', 'retry');
  }
  return row.id;
}

export function crmSender(
  connection: Connection,
  readBase64: (capture: Capture) => Promise<string>,
  http: typeof fetch = fetch,
): Sender {
  const api = connection.baseUrl.replace(/\/+$/, '') + '/api/v1';
  return async (scope, item, progress, save) => {
    const captured = new Date(item.createdAt).toISOString();
    const marker = '[Field capture ' + item.id + ']';
    const attachmentName = 'field-' + item.id + (item.kind === 'photo' ? '.jpg' : '.m4a');
    async function request(path: string, step?: Operation, body?: object): Promise<unknown> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      try {
        const response = await http(api + path, {
          method: step === 'deal-edit' ? 'PATCH' : step ? 'POST' : 'GET', credentials: 'omit', signal: controller.signal,
          headers: {
            Accept: 'application/json', Authorization: 'Bearer ' + connection.token,
            'X-Tenant-Id': scope.tenantId,
            ...(step ? { 'Content-Type': 'application/json', 'Idempotency-Key': operationKey(item, step) } : {}),
          },
          ...(body && { body: JSON.stringify(body) }),
        });
        if (!response.ok) {
          // A definite rejection did not create the row. Retain the write
          // intent for uncertain outcomes (e.g. timeout after a server commit).
          if (step && response.status < 500 && ![408, 409, 412].includes(response.status)) {
            delete progress.uncertain;
            await save(progress);
          }
          throw apiError(response);
        }
        const result: unknown = await response.json();
        if (!isRecord(result) || result.success !== true || !result.data) {
          throw new SyncError('The server response was incomplete. Will retry.', 'retry');
        }
        return result.data;
      } finally {
        clearTimeout(timer);
      }
    }

    async function post(path: string, step: Operation, body: object) {
      progress.uncertain = step;
      await save(progress);
      const data = await request(path, step, body);
      const id = receiptId(data);
      if (step === 'complete' && id !== progress.visit) {
        throw new SyncError('The server returned a different visit.', 'conflict');
      }
      progress[step] = id;
      delete progress.uncertain;
      await save(progress);
      return id;
    }

    if (item.prospect) {
      const { email, firstName, lastName } = item.prospect;
      if (!progress.lead) {
        // Never merge on the strength of an email address. Even an exact hit
        // needs a human choice before the activity can be attached.
        for (const type of ['contact', 'lead'] as const) {
          const page = await request('/' + type + 's?limit=100&search=' + encodeURIComponent(email));
          if (!isRecord(page) || !Array.isArray(page.data)) {
            throw new SyncError('Could not verify prospect matches.', 'retry');
          }
          const matches = page.data.filter(row => isRecord(row) && !row.deletedAt &&
            (!row.tenantId || row.tenantId === scope.tenantId) && typeof row.email === 'string' &&
            row.email.trim().toLowerCase() === email.toLowerCase());
          if (matches.length > 1 || page.hasNextPage) {
            throw new SyncError('Several possible matches. Resolve duplicates in CRM, then retry.', 'failed');
          }
          const row = matches[0];
          if (!row) continue;
          if (type === 'lead' && progress.uncertain === 'lead' && row.ownerId === scope.userId &&
              row.customFields?.fieldCaptureId === item.id) {
            progress.lead = receiptId(row);
            delete progress.uncertain;
            await save(progress);
            break;
          }
          progress.match = {
            id: receiptId(row), entity: type,
            label: [row.firstName, row.lastName].filter(Boolean).join(' ') || email,
            version: typeof row.updatedAt === 'string' ? row.updatedAt : undefined,
          };
          await save(progress);
          throw new SyncError('Possible duplicate. Confirm the record before linking this visit.', 'conflict');
        }
        if (!progress.lead) {
          // CRM lead creation retains successful idempotency receipts. Always
          // replay the same operation key, including after a lost response.
          await post('/leads', 'lead', {
            firstName, lastName, email, ownerId: scope.userId, source: 'MANUAL',
            customFields: { fieldCaptureId: item.id },
          });
        }
      }
      item = { ...item, entity: 'lead', entityId: progress.lead! };
    }
    const parent = '/' + item.entity + 's/' + encodeURIComponent(item.entityId);
    const link = item.entity + 'Id';

    // CRM creates do not promise server-side deduplication. Reconcile an
    // interrupted write using the persisted capture marker across every page.
    // Never infer that a timed-out POST is safe to repeat from a missing row.
    async function recover(step: Operation) {
      if (step === 'complete') {
        const visit = await request('/activities/' + encodeURIComponent(progress.visit!));
        if (isRecord(visit) && visit.id === progress.visit && visit.status === 'COMPLETED') return progress.visit;
        return;
      }
      const path = step === 'attachment' ? parent + '/attachments'
        : (step === 'note' ? '/notes' : '/activities');
      const filter = step === 'attachment' ? '' : '&' + link + '=' + encodeURIComponent(item.entityId);
      for (let page = 1; ; page++) {
        const result = await request(path + '?limit=100&page=' + page + filter);
        const records = isRecord(result) ? result.data : result;
        if (!Array.isArray(records)) throw new SyncError('Could not check the previous upload.', 'retry');
        for (const row of records) {
          if (!isRecord(row) || row.deletedAt || (row.tenantId && row.tenantId !== scope.tenantId)) continue;
          if (step === 'attachment') {
            if (row.fileName === attachmentName && row.uploadedBy === scope.userId &&
                row.recordId === item.entityId && row.fileSize === item.fileSize) return receiptId(row);
          } else if (row[link] === item.entityId) {
            if (step === 'visit' && row.ownerId === scope.userId && isRecord(row.customFields) &&
                row.customFields.fieldCaptureId === item.id) {
              if (row.status === 'COMPLETED') progress.complete = receiptId(row);
              return receiptId(row);
            }
            if (step === 'note' && row.authorId === scope.userId && typeof row.content === 'string' &&
                row.content.endsWith(marker)) return receiptId(row);
          }
        }
        if (isRecord(result) ? result.hasNextPage !== true : records.length < 100) return;
        await save(progress);
      }
    }

    const entity = await request(parent);
    if (!isRecord(entity) || entity.id !== item.entityId || (entity.tenantId && entity.tenantId !== scope.tenantId)) {
      throw new SyncError('Could not verify the destination record.', 'failed');
    }
    if (item.entity === 'lead' && item.baseUpdatedAt && (entity.ownerId !== scope.userId ||
        entity.status === 'CONVERTED' || entity.status === 'UNQUALIFIED')) {
      throw new SyncError('Lead reassigned or closed. Review capture before syncing.', 'conflict');
    }
    if (entity.deletedAt) throw new SyncError('The record is no longer available.', 'conflict');
    const version = typeof entity.updatedAt === 'string' ? entity.updatedAt : undefined;
    if (item.kind === 'deal-edit') {
      const { stageId, expectedCloseDate } = item;
      const currentDate = typeof entity.expectedCloseDate === 'string' ? entity.expectedCloseDate.slice(0, 10) : null;
      // The previous PATCH may have committed just before a lost response.
      if ((!stageId || stageId === entity.stageId) && (expectedCloseDate === undefined || expectedCloseDate === currentDate)) {
        return item.entityId;
      }
      if (entity.status !== 'OPEN' || !version || versionChanged(item.baseUpdatedAt, version)) {
        throw new SyncError('The deal changed. Review the current stage and close date before applying your edit.', 'conflict', version);
      }
      const updated = await request(parent, 'deal-edit', {
        stageId, expectedCloseDate: expectedCloseDate ? expectedCloseDate + 'T00:00:00.000Z' : expectedCloseDate,
        version: entity.version,
      });
      if (receiptId(updated) !== item.entityId) throw new SyncError('Could not confirm deal edit.', 'conflict');
      return item.entityId;
    }
    const pending = progress.uncertain;
    if (pending) {
      const receipt = await recover(pending);
      if (!receipt) {
        throw new SyncError('Previous upload unconfirmed. Check CRM before sending again.', 'conflict', version);
      }
      progress[pending] = receipt;
      delete progress.uncertain;
      await save(progress);
    }
    if (progress.complete) return progress.complete;
    if (progress.note) return progress.attachment ?? progress.note;
    if (progress.attachment && !item.text.trim()) return progress.attachment;
    if (versionChanged(item.baseUpdatedAt, version)) {
      throw new SyncError('The linked record changed after capture. Review before adding this entry.', 'conflict', version);
    }

    if (item.kind === 'visit') {
      const visitId = progress.visit ?? await post('/activities', 'visit', {
        type: 'MEETING', subject: 'Field visit', description: item.text, ownerId: scope.userId,
        [link]: item.entityId, startDate: captured, endDate: captured,
        customFields: { fieldCaptureId: item.id, fieldVisit: true },
      });
      return post('/activities/' + encodeURIComponent(visitId) + '/complete', 'complete', {
        outcome: item.text.trim().slice(0, 1000) || 'Field visit completed',
      });
    }
    if ((item.kind === 'voice' || item.kind === 'photo') && !progress.attachment) {
      const contentBase64 = await readBase64(item);
      await post(parent + '/attachments', 'attachment', {
        fileName: attachmentName, mimeType: item.mimeType, fileSize: item.fileSize, contentBase64,
      });
    }
    if (item.text.trim()) {
      const suffix = progress.attachment ? '\n' + attachmentName : '';
      await post('/notes', 'note', { [link]: item.entityId, content: item.text + suffix + '\n' + captured + ' ' + marker });
    }
    return (progress.attachment ?? progress.note)!;
  };
}
