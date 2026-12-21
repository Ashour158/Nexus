import { callInternalService } from '@nexus/service-utils';

interface AccountLookup {
  account: {
    findFirst(args: { where: { tenantId: string; code: string }; select: { id: true } }): PromiseLike<{ id: string } | null>;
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
  if (!baseUrl || !process.env.INTERNAL_SERVICE_TOKEN?.trim()) return null;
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
    const taken = await db.account.findFirst({ where: { tenantId, code }, select: { id: true } });
    if (!taken) return code;
  }
  return null;
}
