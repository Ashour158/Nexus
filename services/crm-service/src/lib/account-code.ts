import type { CrmPrisma } from '../prisma.js';
import { BusinessRuleError, callInternalService } from '@nexus/service-utils';

interface AccountLookup {
  account: {
    findFirst(args: {
      where: { tenantId: string; deletedAt: Record<string, never>; code: { equals: string; mode: 'insensitive' } };
      select: { id: true };
    }): PromiseLike<{ id: string } | null>;
  };
}

/**
 * Account references are optional. Never issue local timestamp substitutes, change an
 * existing record, or call the legal document counters. Metadata owns the sequence.
 */
export async function accountCode(
  db: AccountLookup,
  tenantId: string,
  input: { code?: string | null; ownerId?: string; industry?: string | null },
): Promise<string | null> {
  if (input.code?.trim()) return input.code;
  const baseUrl = process.env.METADATA_SERVICE_URL;
  if (!baseUrl) return null;
  // A legacy/manual account can predate the sequence. Try a bounded number of
  // allocations rather than silently giving that identifier to a second buyer.
  for (let attempt = 0; attempt < 3; attempt++) {
    let code: string;
    try {
      const result = await callInternalService<{ success: boolean; data?: { code?: string } }>({
        service: 'metadata-service', baseUrl, tenantId, method: 'POST', timeoutMs: 900,
        path: '/api/v1/internal/codes/ACCOUNT/allocate',
        body: { tenantId, ownerId: input.ownerId, category: input.industry ?? undefined },
      });
      const value = result.data?.code;
      if (!result.success || typeof value !== 'string' || !value.trim() || value.length > 100) return null;
      code = value;
    } catch {
      // No active rule, missing service credentials, or a temporarily unavailable allocator.
      return null;
    }
    // The preflight and final reservation must agree on archived records and case.
    const taken = await db.account.findFirst({
      where: { tenantId, deletedAt: {}, code: { equals: code.trim(), mode: 'insensitive' } }, select: { id: true },
    });
    if (!taken) return code;
  }
  return null;
}

/** Call only inside the transaction that inserts the account. Historical
 * duplicates are preserved. New writers share one lock across intake paths. */
export async function reserveAccountCode(
  tx: Pick<CrmPrisma, '$executeRaw' | 'account'>,
  tenantId: string,
  value: string | null,
): Promise<string | null> {
  const code = value?.trim();
  if (!code) return null;
  const key = JSON.stringify(['account-code', tenantId, code.toLowerCase()]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  const clash = await tx.account.findFirst({
    // Explicitly include deleted rows. Their codes remain reserved on restore.
    where: { tenantId, deletedAt: {}, code: { equals: code, mode: 'insensitive' } }, select: { id:true },
  });
  if (clash) throw new BusinessRuleError('This account code is already in use.');
  return code;
}
