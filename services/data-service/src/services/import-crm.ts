import { createHash } from 'node:crypto';
import { Prisma } from '../../../../node_modules/.prisma/data-client/index.js';
import { CreateActivitySchema, CreateAccountSchema, CreateContactSchema, CreateDealSchema, CreateLeadSchema } from '@nexus/validation';

export interface CrmImport {
  tenantId: string;
  createdBy: string;
  module: string;
}

export const crmBase = () => (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/\/+$/, '').replace(/\/api\/v1$/, '') + '/api/v1';

export async function readCrm(job: CrmImport, authorization: string | undefined, path: string) {
  if (!authorization) throw new Error('Sign in before checking the CRM.');
  const response = await fetch(crmBase() + '/' + path, {
    headers: { authorization, 'x-tenant-id': job.tenantId },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success || !result.data) throw new Error('Unable to read CRM records. Check your access and retry.');
  return result.data;
}

export async function initialStage(job: CrmImport, token?: string): Promise<{ pipelineId: string; stageId: string }> {
  const list = await readCrm(job, token, 'pipelines');
  if (!Array.isArray(list)) throw new Error('Could not load pipelines.');
  const pipeline = list.find(p => p.isDefault) ?? list[0];
  const stage = pipeline?.stages?.find((s: {isWon?: boolean; isLost?: boolean}) => !s.isWon && !s.isLost);
  if (!pipeline?.id || !stage?.id) throw new Error('Create an open stage in the default pipeline or supply pipelineId and stageId.');
  return { pipelineId: pipeline.id, stageId: stage.id };
}

export function prepareDeal(value: Record<string, unknown>) {
  const amount = String(value.amount ?? '').trim();
  if (!/^\d{1,16}(?:\.\d{1,2})?$/.test(amount)) throw new Error('Use a non-negative deal amount with up to two decimal places.');
  const exact = new Prisma.Decimal(amount);
  // CRM accepts a JSON number. Never send a value that changes at this boundary.
  if (!exact.eq(String(exact.toNumber()))) throw new Error('Deal amount exceeds the precision of the CRM import API.');
  const currency = String(value.currency ?? '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Use a three-letter currency code.');
  const date = value.expectedCloseDate ? String(value.expectedCloseDate) : undefined;
  if (date && (!/^\d{4}-\d{2}-\d{2}(?:T.*Z)?$/.test(date) || !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date.slice(0, 10))) throw new Error('Invalid expectedCloseDate. Use YYYY-MM-DD.');
  if (value.probability != null && !/^\d{1,3}$/.test(String(value.probability))) throw new Error('Probability must be a whole percentage.');
  return {
    ...value, amount: exact.toNumber(), currency, source: 'IMPORT',
    probability: value.probability != null ? Number(value.probability) : undefined,
    expectedCloseDate: date ? new Date(date).toISOString() : undefined,
  };
}

// Explicitly limit imports to unsent work. Meetings, email and other
// communication types have additional invitation or delivery semantics.
export function prepareActivity(job: CrmImport, row: Record<string, unknown>) {
  const type = job.module === 'tasks' ? 'TASK' : String(row.type ?? '').trim().toUpperCase();
  if (!['TASK', 'CALL', 'FOLLOW_UP'].includes(type)) throw new Error('Use TASK, CALL or FOLLOW_UP.');
  let dueDate: string | undefined;
  if (row.dueDate) {
    const raw = String(row.dueDate);
    if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(raw) ||
      !Number.isFinite(Date.parse(raw)) || new Date(raw).toISOString().slice(0, 10) !== raw.slice(0, 10)) {
      throw new Error('Use YYYY-MM-DD or an ISO timestamp in UTC for dueDate.');
    }
    dueDate = new Date(raw).toISOString();
  }
  const result = CreateActivitySchema.safeParse({
    type, subject: String(row.subject ?? '').trim(), description: row.description, dueDate,
    accountId: row.accountId, ownerId: job.createdBy,
    priority: row.priority ? String(row.priority).trim().toUpperCase() : 'NORMAL',
  });
  if (!result.success || !result.data.accountId) throw new Error('Check subject, accountId, description and priority.');
  return result.data;
}

const dealWithDefaultStage = CreateDealSchema.omit({ pipelineId: true, stageId: true });

// Preview and submission validate the same fields before considering duplicates.
// The default pipeline is resolved only on submission, once per file.
export function prepareCrmRow(job: CrmImport, value: Record<string, unknown>): Record<string, unknown> {
  if (job.module === 'tasks' || job.module === 'activities') return prepareActivity(job, value);
  if (job.module === 'leads') value = { ...value, source: 'IMPORT' };
  if (job.module === 'deals') {
    if (!!value.pipelineId !== !!value.stageId) throw new Error('Supply both pipelineId and stageId, or omit both.');
    value = prepareDeal(value);
  }
  const schema = job.module === 'leads' ? CreateLeadSchema : job.module === 'contacts' ? CreateContactSchema
    : job.module === 'deals' ? (value.pipelineId ? CreateDealSchema : dealWithDefaultStage) : CreateAccountSchema;
  const result = schema.safeParse({ ...value, ownerId: job.createdBy });
  if (!result.success) {
    throw new Error(result.error.issues.map(i => i.path.join('.') + ' · ' + i.message).join(', '));
  }
  return result.data;
}

// Only the owning CRM service creates records. It applies permissions, tenant
// checks and validation, and publishes the domain event after persistence.
export async function createCrmRow(
  job: CrmImport,
  value: Record<string, unknown>,
  authorization: string | undefined,
  seen: Set<string>,
  getStage = () => initialStage(job, authorization),
  reserve?: () => Promise<{ confirm: (id: string) => Promise<unknown>; reject: () => Promise<unknown> }>,
) {
  if (!authorization) throw new Error('CRM import needs an authenticated user. Run this job manually.');
  value = prepareCrmRow(job, value);
  const activity = job.module === 'tasks' || job.module === 'activities';
  if (activity) {
    const account = await readCrm(job, authorization, 'accounts/' + encodeURIComponent(String(value.accountId)));
    if (account.id !== value.accountId || (account.tenantId && account.tenantId !== job.tenantId) || account.deletedAt) {
      throw new Error('Account unavailable in this workspace.');
    }
  }
  if (job.module === 'deals' && !value.pipelineId) {
    value = CreateDealSchema.parse({ ...value, ...await getStage() });
  }
  const body = JSON.stringify(value);
  // Stable when an interrupted upload or a rejected row is resubmitted.
  const key = 'csv-' + createHash('sha256').update(JSON.stringify([job.tenantId, job.module, body])).digest('hex');
  if (seen.has(key)) throw new Error('Identical row already included in this file.');
  seen.add(key);
  // Reserve only after validation. Retain the reservation for ambiguous network
  // failures so replay cannot create a duplicate after a lost response.
  const identity = await reserve?.();
  const res = await fetch(crmBase() + '/' + (activity ? 'activities' : job.module), {
    method: 'POST',
    headers: {
      authorization,
      'x-tenant-id': job.tenantId,
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  const response = await res.json().catch(() => null) as {
    success?: boolean; data?: { id?: string; tenantId?: string }; error?: { message?: string }
  } | null;
  if (!res.ok || response?.success !== true || !response.data?.id ||
      (response.data.tenantId && response.data.tenantId !== job.tenantId)) {
    if ([400, 401, 403, 404, 422].includes(res.status) && response?.success === false) await identity?.reject();
    throw new Error(response?.error?.message || 'CRM did not confirm creation (' + res.status + ').');
  }
  await identity?.confirm(response.data.id);
}
