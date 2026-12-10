/**
 * In-process store for synchronous CRM imports.
 *
 * The import dialogs post a file, then poll the job endpoint for counts. The
 * data-service job engine is asynchronous and, for CRM modules, only published
 * contact.created / account.created / lead.created to Kafka with no consumer on
 * the other side, so the dialog showed "imported" for rows that were never
 * written. CRM imports now run synchronously against crm-service, and this keeps
 * the result around long enough for the poll to read it.
 *
 * Single process only. If the web app is ever scaled beyond one instance, this
 * moves to a table.
 */
export interface ImportJobRecord {
  id: string;
  module: string;
  status: 'COMPLETED' | 'FAILED';
  total: number;
  imported: number;
  failed: number;
  errors: Array<{ row: number; error: string }>;
  startedAt: string;
  finishedAt: string;
}

const TTL_MS = 60 * 60 * 1000;

const globalStore = globalThis as unknown as { __nexusImportJobs?: Map<string, ImportJobRecord> };
const store: Map<string, ImportJobRecord> = globalStore.__nexusImportJobs ?? new Map();
globalStore.__nexusImportJobs = store;

export function putImportJob(record: ImportJobRecord): ImportJobRecord {
  const cutoff = Date.now() - TTL_MS;
  for (const [key, value] of store) {
    if (Date.parse(value.finishedAt) < cutoff) store.delete(key);
  }
  store.set(record.id, record);
  return record;
}

export function getImportJob(id: string): ImportJobRecord | undefined {
  return store.get(id);
}
