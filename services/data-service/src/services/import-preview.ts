import type { DataPrisma } from '../prisma.js';
import { reviewExternalRows } from './import-changes.js';
import { externalKey } from './import-identity.js';
import { CreateContactSchema, CreateLeadSchema } from '@nexus/validation';
import { getModuleConfig, validateRow } from '../lib/import-modules.js';
import { parseCsv } from '../lib/csv.js';
import { prepareActivity, readCrm, type CrmImport } from './import-crm.js';

type Row = Record<string, unknown>;
type Duplicate = { row: number; reason: string; originalRow?: number };
const text = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

// Suggestions, never automatic merges. A company can have multiple deals,
// while a shared switchboard is not a reliable contact identifier.
function identity(module: string, row: Row) {
  if ((module === 'activities' || module === 'tasks') && row.accountId && row.subject) {
    const due = row.dueDate ? Date.parse(String(row.dueDate)) : null;
    return { key: JSON.stringify([row.accountId, row.type, text(row.subject), due]), reason: 'Same company, activity type, subject and due date' };
  }
  const name = text(row.name);
  if (module === 'contacts' || module === 'leads') {
    const email = text(row.email);
    if (email) return { key: 'email:' + email, reason: 'Same email' };
    const phone = text(row.phone).replace(/[ ()-]/g, '');
    if (module === 'leads' && phone.length >= 8) return { key: 'phone:' + phone, reason: 'Same phone' };
    if (module === 'leads') return { key: JSON.stringify([text(row.firstName), text(row.lastName), text(row.company)]), reason: 'Same name and company' };
    if (phone.length >= 8 && row.accountId) return {
      key: JSON.stringify([row.accountId, phone, text(row.lastName)]), reason: 'Same company, surname and phone',
    };
  }
  if (module === 'accounts' && name) return { key: name, reason: 'Same company name' };
  if (module === 'deals' && name && row.accountId) return {
    key: JSON.stringify([row.accountId, name]), reason: 'Same deal name and company',
  };
  return null;
}

export async function previewCrm(
  job: CrmImport, authorization: string | undefined, buffer: Buffer, mapping: Record<string, string>,
  known?: (module: string, hashes: string[]) => Promise<string[]>,
  db?: DataPrisma,
) {
  const { rows, headers } = parseCsv(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  if (rows.length > 5000) throw new Error('Upload up to 5,000 rows at a time.');
  const entries = Object.entries(mapping);
  if (!entries.length || entries.some(([name, field]) => !headers.includes(name) || !field) ||
    new Set(Object.values(mapping)).size !== entries.length) throw new Error('Check each source and destination column.');
  const invalid: { row: number; error: string }[] = [];
  const duplicates: Duplicate[] = [];
  const identities = new Map<string, number>();
  const first = new Map<string, number>();
  const pending = new Map<string, Duplicate>();
  rows.forEach((source, i) => {
    let row: Row = Object.fromEntries(entries.map(([column, target]) => [target, source[column]]));
    if ('externalId' in row) {
      try {
        const { keyHash } = externalKey(job.tenantId, job.module, row.externalId);
        const originalRow = identities.get(keyHash);
        if (originalRow) {
          invalid.push({ row: i + 2, error: 'External ID repeats row ' + originalRow });
          return;
        }
        identities.set(keyHash, i + 2);
        delete row.externalId;
      } catch (err) {
        invalid.push({ row: i + 2, error: (err as Error).message });
        return;
      }
    }
    if (job.module === 'activities' || job.module === 'tasks') {
      const result = validateRow(getModuleConfig(job.module), row as Record<string, string>);
      try {
        if (!result.ok) throw new Error(result.error);
        row = prepareActivity(job, result.value);
      } catch (error) {
        invalid.push({ row: i + 2, error: error instanceof Error ? error.message : 'Invalid activity.' });
        return;
      }
    }
    if (job.module === 'accounts' || (job.module === 'deals' && ('amount' in row || 'currency' in row))) {
      const checked = validateRow(getModuleConfig(job.module), row as Record<string,string>);
      if (!checked.ok) {
        invalid.push({ row: i+2, error: checked.error });
        return;
      }
    }
    if ((job.module === 'contacts' || job.module === 'leads')) {
      // Invalid rows cannot shadow valid rows with the same identifier.
      const result = validateRow(getModuleConfig(job.module), row as Record<string, string>);
      if (!result.ok) {
        invalid.push({ row: i + 2, error: result.error });
        return;
      }
      const schema = job.module === 'leads' ? CreateLeadSchema : CreateContactSchema;
      const contact = schema.safeParse({ ...result.value, ownerId: job.createdBy });
      if (!contact.success) {
        invalid.push({ row: i + 2, error: contact.error.issues.map(issue => issue.path.join('.') + ' · ' + issue.message).join(', ') });
        return;
      }
    }
    const id = identity(job.module, row);
    if (!id) return;
    const originalRow = first.get(id.key);
    if (originalRow) duplicates.push({ row: i + 2, reason: id.reason, originalRow });
    else {
      first.set(id.key, i + 2);
      pending.set(id.key, { row: i + 2, reason: id.reason });
    }
  });
  const changes = identities.size && db ? await reviewExternalRows(db, job, authorization, rows, mapping, identities) : [];
  for (const change of changes) {
    if (change.error && !invalid.some(item => item.row === change.row)) invalid.push({ row: change.row, error: change.error });
    duplicates.push({ row: change.row, reason: change.error || (change.review?.fields.length ? 'External ID with changes' : 'Already up to date') });
  }
  if (identities.size && known && !db) {
    const previous = await known(job.module === 'tasks' ? 'activities' : job.module, [...identities.keys()]);
    for (const hash of previous) {
      const row = identities.get(hash);
      if (row) duplicates.push({ row, reason: 'External ID already submitted' });
    }
  }
  // Only read records visible to this actor. Return row numbers, never CRM PII.
  const deadline = Date.now() + 30_000;
  for (let page = 1; pending.size; page++) {
    if (page > 1000 || Date.now() > deadline) throw new Error('Could not complete the duplicate scan in time.');
    const result = await readCrm(job, authorization, (job.module === 'tasks' ? 'activities?type=TASK&' : job.module + '?') + 'limit=100&page=' + page);
    if (!Array.isArray(result.data) || !Number.isInteger(result.totalPages) || result.totalPages < 0) {
      throw new Error('Could not verify existing CRM records.');
    }
    for (const record of result.data) {
      if (record.tenantId && record.tenantId !== job.tenantId) throw new Error('CRM returned an invalid workspace.');
      const id = identity(job.module, record);
      const entry = id && pending.get(id.key);
      if (entry && id) {
        duplicates.push(entry);
        pending.delete(id.key);
      }
    }
    if (page >= result.totalPages) break;
  }
  return { totalRows: rows.length, ...(changes.length ? { changes } : {}), ...(invalid.length || ['contacts', 'leads', 'tasks', 'activities'].includes(job.module) ? { invalid } : {}),
    duplicates: [...new Map(duplicates.map(entry => [entry.row, entry])).values()].sort((a, b) => a.row - b.row) };
}
