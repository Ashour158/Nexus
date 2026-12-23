import type { DataPrisma } from '../prisma.js';
import { crmBase, prepareActivity, prepareDeal, readCrm, type CrmImport } from './import-crm.js';
import { externalKey } from './import-identity.js';
import { getModuleConfig, validateRow } from '../lib/import-modules.js';

type Values = Record<string, unknown>;
export type Review = { keyHash: string; updatedAt: string; fields: string[] };
type Identity = { keyHash: string; recordId: string | null };
const family = (name: string) => name === 'tasks' ? 'activities' : name;
const protectedFields = new Set(['accountId', 'pipelineId', 'stageId', 'type', 'currency']);
const pathFor = (module: string, id: string) => family(module) + '/' + encodeURIComponent(id);

function normalize(module: string, values: Values, actor: CrmImport): Values {
  if (module === 'deals') return prepareDeal(values);
  if (family(module) === 'activities') return prepareActivity(actor, values);
  return values;
}

// Blank cells leave current values alone. Ownership, consent, record links,
// stage and currency are never retargeted by an external identifier.
async function plan(job: CrmImport, token: string | undefined, identity: Identity, values: Values) {
  if (!identity.recordId) throw Error('External ID has an unresolved submission.');
  const current = await readCrm(job, token, pathFor(job.module, identity.recordId));
  if (current.id !== identity.recordId || current.deletedAt || (current.tenantId && current.tenantId !== job.tenantId) ||
      !current.updatedAt || !Number.isFinite(Date.parse(current.updatedAt))) throw Error('Current record revision unavailable.');
  const proposed = normalize(job.module, values, job);
  const before: Values = {};
  const patch: Values = {};
  for (const key of Object.keys(values)) {
    const next = proposed[key];
    if (next === undefined || next === '') continue;
    if (!Object.hasOwn(current, key) || (current[key] != null && !['string','number'].includes(typeof current[key]))) {
      throw Error(key + ' is unavailable for an update.');
    }
    const previous = current[key];
    if (previous != null && (String(next) === String(previous) ||
        (key === 'amount' && Number(previous) === Number(next)) ||
        (key.endsWith('Date') && Date.parse(String(previous)) === Date.parse(String(next))))) continue;
    if (protectedFields.has(key)) throw Error(key + ' cannot change during import.');
    before[key] = (key === 'amount' || key === 'annualRevenue') && previous != null ? Number(previous) : previous;
    patch[key] = next;
  }
  return { before, patch, review: { keyHash: identity.keyHash, updatedAt: String(current.updatedAt), fields: Object.keys(patch).sort() } };
}

export async function reviewExternalRows(db: DataPrisma, job: CrmImport, token: string | undefined,
  rows: Array<Record<string,string>>, mapping: Record<string,string>, identities: Map<string,number>) {
  const known = await db.crmImportIdentity.findMany({
    where: { tenantId: job.tenantId, module: family(job.module), keyHash: { in: [...identities.keys()] } },
    select: { keyHash: true, recordId: true },
  });
  const results: Array<{row: number; review?: Review; error?: string}> = [];
  for (let start=0; start<known.length; start+=5) {
    await Promise.all(known.slice(start,start+5).map(async item => {
      const row = identities.get(item.keyHash)!;
      const source = rows[row-2]!;
      const mapped = Object.fromEntries(Object.entries(mapping).filter(([, key]) => key !== 'externalId')
        .map(([column,key]) => [key, source[column] ?? '']));
      try {
        const value = validateRow(getModuleConfig(job.module), mapped);
        if (!value.ok) throw Error(value.error);
        const { review } = await plan(job, token, item, value.value);
        results.push({ row, review });
      } catch (error) {
        results.push({ row, error: error instanceof Error ? error.message : 'Could not compare this record.' });
      }
    }));
  }
  return results.sort((a,b) => a.row-b.row);
}

async function update(job: CrmImport, token: string, id: string, revision: string, fields: Values) {
  const res = await fetch(crmBase() + '/' + pathFor(job.module, id), {
    method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { authorization: token, 'x-tenant-id': job.tenantId, 'content-type': 'application/json', 'if-match': '"' + revision + '"' },
    body: JSON.stringify(fields),
  });
  if (res.status === 412 || res.status === 409) throw Error('Record changed. Preview the current revision again.');
  const result = await res.json().catch(() => null);
  if (!res.ok || !result?.success || result.data?.id !== id || !result.data.updatedAt ||
      (result.data.tenantId && result.data.tenantId !== job.tenantId)) throw Error('CRM did not confirm the update. Check the record before retrying.');
  return String(result.data.updatedAt);
}

export async function applyReviewedChange(db: DataPrisma, job: CrmImport & { id: string }, token: string | undefined,
    value: Values, key: string, review: Review, row: number) {
  const filter = externalKey(job.tenantId, job.module, key);
  const identity = await db.crmImportIdentity.findFirst({ where: filter });
  if (!identity?.recordId || !token || review.keyHash !== filter.keyHash) throw Error('External identity unavailable.');
  const next = await plan(job, token, identity, value);
  if (review.updatedAt !== next.review.updatedAt || review.fields.join(',') !== next.review.fields.join(',')) {
    throw Error('Record changed after preview. Check the latest values.');
  }
  if (!next.review.fields.length) return;
  const change = await db.crmImportChange.create({ data: {
    tenantId: job.tenantId, jobId: job.id, actorId: job.createdBy, module: job.module,
    recordId: identity.recordId, row, before: next.before as object,
  } });
  const revision = await update(job, token, identity.recordId, review.updatedAt, next.patch);
  await db.crmImportChange.update({ where: { id: change.id, tenantId: job.tenantId }, data: { state: 'APPLIED', revision } });
}

export async function importReceipt(db: DataPrisma, tenantId: string, actorId: string, jobId: string, reverseToken?: string) {
  const rows = await db.crmImportChange.findMany({ where: { tenantId, actorId, jobId }, orderBy: { row: 'asc' } });
  const outcomes = [];
  for (const change of rows) {
    const fields = Object.keys(change.before as Values);
    const status = { row: change.row, fields, state: change.state };
    if (reverseToken && change.state === 'APPLIED' && change.revision) {
      try {
        const context = { tenantId, createdBy: actorId, module: change.module };
        const current = await readCrm(context, reverseToken, pathFor(change.module,change.recordId));
        if (current.id !== change.recordId || current.updatedAt !== change.revision ||
            fields.some(key => !Object.hasOwn(current, key))) throw Error('Revision or access changed.');
        await update(context, reverseToken, change.recordId, change.revision, change.before as Values);
        await db.crmImportChange.update({ where: { id: change.id, tenantId, actorId, state: 'APPLIED' },
          data: { state: 'REVERSED', reversedAt: new Date(), before: {} } });
        status.state = 'REVERSED';
      } catch {
        status.state = 'REVIEW';
      }
    }
    outcomes.push(status);
  }
  return outcomes;
}
