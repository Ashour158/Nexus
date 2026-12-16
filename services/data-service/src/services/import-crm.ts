import { createHash } from 'node:crypto';
import { CreateAccountSchema, CreateContactSchema } from '@nexus/validation';

interface CrmImport {
  tenantId: string;
  createdBy: string;
  module: string;
}

// Only the owning CRM service creates records. It applies permissions, tenant
// checks and validation, and publishes the domain event after persistence.
export async function createCrmRow(
  job: CrmImport,
  value: Record<string, unknown>,
  authorization: string | undefined,
  seen: Set<string>
) {
  if (!authorization) throw new Error('CRM import needs an authenticated user. Run this job manually.');
  const schema = job.module === 'contacts' ? CreateContactSchema : CreateAccountSchema;
  const result = schema.safeParse({ ...value, ownerId: job.createdBy });
  if (!result.success) {
    throw new Error(result.error.issues.map(i => i.path.join('.') + ' · ' + i.message).join(', '));
  }
  const base = (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/\/$/, '').replace(/\/api\/v1$/, '');
  const body = JSON.stringify(result.data);
  // Stable when an interrupted upload or a rejected row is resubmitted.
  const key = 'csv-' + createHash('sha256').update(JSON.stringify([job.tenantId, job.module, body])).digest('hex');
  if (seen.has(key)) throw new Error('Identical row already included in this file.');
  seen.add(key);
  const res = await fetch(base + '/api/v1/' + job.module, {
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
    throw new Error(response?.error?.message || 'CRM did not confirm creation (' + res.status + ').');
  }
}
