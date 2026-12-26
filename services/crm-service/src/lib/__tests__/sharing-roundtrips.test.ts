import { describe, expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import type { CrmPrisma } from '../../prisma.js';
import { canAccessRecord, filterReadableRecords } from '../sharing.js';

const jwt = { tenantId: 'tenant-a', sub: 'seller', roles: ['SALES_REP'] } as JwtPayload;
const record = { id: 'foreign-owner', ownerId: 'other' };

function makeClient() {
  const tx = {
    $executeRawUnsafe: vi.fn(async (_sql: string) => 1),
    orgWideDefault: { findFirst: vi.fn(async () => ({ accessLevel: 'PRIVATE', grantHierarchyAccess: false })) },
    sharingRule: { findMany: vi.fn(async () => []) },
    manualShare: { findMany: vi.fn(async () => [
      { recordId: record.id, granteeType: 'USER', granteeId: jwt.sub, accessLevel: 'READ' },
    ]) },
  };
  const transaction = vi.fn(async (work: (db: typeof tx) => Promise<unknown>) => work(tx));
  const db = createTenantScopedClient({ $transaction: transaction }) as unknown as CrmPrisma;
  return { db, tx, transaction };
}

describe('tenant-bound CRM sharing on detail and dashboard reads', () => {
  it('binds once per decision and evaluates grants afresh after revocation', async () => {
    const { db, tx, transaction } = makeClient();
    await runInTenantScope({ tenantId: jwt.tenantId, userId: jwt.sub }, async () => {
      const own = { id: 'owned', ownerId: jwt.sub };
      expect(await filterReadableRecords(db, jwt.tenantId, jwt, 'account', [own, record])).toEqual([own, record]);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(expect.stringContaining(jwt.tenantId));
      expect(tx.manualShare.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { tenantId: jwt.tenantId, module: 'account', recordId: { in: [own.id, record.id] } },
      }));
      tx.manualShare.findMany.mockResolvedValueOnce([]);
      expect(await canAccessRecord(db, jwt.tenantId, jwt, 'account', record, 'read')).toBe(false);
      expect(transaction).toHaveBeenCalledTimes(2);
    });
  });

  it('still refuses when the tenant is missing or any policy read fails, including for owners', async () => {
    const { db, tx, transaction } = makeClient();
    await expect(canAccessRecord(db, jwt.tenantId, jwt, 'deal', record, 'read'))
      .rejects.toMatchObject({ code: 'GOVERNANCE_UNAVAILABLE' });
    expect(transaction).not.toHaveBeenCalled();
    tx.sharingRule.findMany.mockRejectedValueOnce(new Error('timeout'));
    await runInTenantScope({ tenantId: jwt.tenantId, userId: jwt.sub }, async () => {
      await expect(canAccessRecord(db, jwt.tenantId, jwt, 'activity', { ownerId: jwt.sub }, 'read'))
        .rejects.toMatchObject({ code: 'GOVERNANCE_UNAVAILABLE' });
    });
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
