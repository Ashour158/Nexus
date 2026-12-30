import { createHash } from 'node:crypto';
import type { DataPrisma } from '../prisma.js';

export function externalKey(tenantId: string, module: string, value: unknown) {
  if (typeof value === 'string' && value.trim().toUpperCase() === 'REPLACE_WITH_EXTERNAL_ID') {
    throw new Error('Replace externalId with a unique, stable source ID for each row or skip this column.');
  }
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,149}$/.test(value.trim())) {
    throw new Error('externalId requires 1–150 letters, digits or . _ : / - starting with a letter or digit.');
  }
  // Tasks share their identity namespace with activities.
  const family = module === 'tasks' ? 'activities' : module;
  const keyHash = createHash('sha256').update(JSON.stringify([tenantId, family, value.trim()])).digest('hex');
  return { tenantId, module: family, keyHash };
}

export async function reserveIdentity(
  db: DataPrisma, job: { id: string; tenantId: string; module: string }, value: string,
) {
  const key = externalKey(job.tenantId, job.module, value);
  try {
    const row = await db.crmImportIdentity.create({ data: { ...key, sourceJobId: job.id } });
    const where = { id: row.id, tenantId: key.tenantId, recordId: null };
    return {
      confirm: (recordId: string) => db.crmImportIdentity.update({ where, data: { recordId } }),
      reject: () => db.crmImportIdentity.delete({ where }),
    };
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2002') throw error;
    throw new Error('External ID previously submitted. Review the original CRM record or pending receipt.');
  }
}
