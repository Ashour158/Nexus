import { BusinessRuleError } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';

export async function lockRestorableAccount(tx: Pick<CrmPrisma, '$queryRaw'>, tenantId: string, accountId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Account" WHERE id = ${accountId} AND "tenantId" = ${tenantId}
      AND "deletedAt" IS NULL AND "archiveHeldAt" IS NULL FOR UPDATE`;
  if (!rows.length) throw new BusinessRuleError('Restore the linked account before restoring this record.');
}
