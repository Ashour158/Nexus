import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { NexusError, NotFoundError } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';
import { auditCredit, lockCredit } from './credit-ledger.js';
import { dispatchCreditHold } from './credit-approval.js';

interface CreditPolicy {
  currency: string; creditLimit: string | null; maxOverdueDays: number | null;
  holdStatus?: 'ACTIVE' | 'WATCH' | 'BLOCKED';
}

const balance = z.string().regex(/^\d{1,18}(?:\.\d{1,3})?$/);
export const agingSnapshot = z.object({
  accountId: z.string().min(1), currency: z.string().regex(/^[A-Z]{3}$/),
  externalOpenArBalance: balance, overdueAmount: balance,
  oldestOpenInvoiceDate: z.coerce.date().nullable(), asOf: z.coerce.date(),
}).refine(s => new Decimal(s.overdueAmount).lte(s.externalOpenArBalance) &&
  (!new Decimal(s.overdueAmount).gt(0) || !!s.oldestOpenInvoiceDate) &&
  s.asOf.getTime() <= Date.now() + 60000);

export function creditProfiles(prisma: FinancePrisma) {
  return {
    ingestAging(tenantId: string, input: z.infer<typeof agingSnapshot>) {
      const { accountId, asOf, currency, ...totals } = input;
      return prisma.$transaction(async tx => {
        await lockCredit(tx, tenantId, accountId);
        const before = await tx.accountCreditProfile.findFirst({ where: { tenantId, accountId } });
        if (before && before.currency !== currency) return 'CURRENCY_MISMATCH';
        if (before?.erpSyncedAt && before.erpSyncedAt >= asOf) return 'UNCHANGED';
        const data = { ...totals, erpSyncedAt: asOf };
        await tx.accountCreditProfile.upsert({
          where: { tenantId_accountId: { tenantId, accountId } },
          create: { tenantId, accountId, currency, ...data }, update: data,
        });
        return 'APPLIED';
      });
    },
    get(tenantId: string, accountId: string) {
      return prisma.accountCreditProfile.findFirst({ where: { tenantId, accountId } });
    },
    save(tenantId: string, accountId: string, actorId: string, input: CreditPolicy) {
      return prisma.$transaction(async tx => {
        await lockCredit(tx, tenantId, accountId);
        const before = await tx.accountCreditProfile.findFirst({ where: { tenantId, accountId } });
        if (before && before.currency !== input.currency && before.externalOpenArBalance != null) {
          throw new NexusError('CREDIT_CURRENCY_LOCKED', 'Reconcile the ERP balance before changing currency.', 409);
        }
        const open = await tx.creditHoldRecord.findFirst({ where: { tenantId, accountId, status: 'OPEN' } });
        const holdStatus = input.holdStatus === 'BLOCKED' || (before?.holdStatus === 'BLOCKED' && !input.holdStatus)
          ? 'BLOCKED' : open ? 'HOLD' : input.holdStatus ?? before?.holdStatus ?? 'ACTIVE';
        const data = { ...input, holdStatus, overrideUntil: null };
        const saved = await tx.accountCreditProfile.upsert({
          where: { tenantId_accountId: { tenantId, accountId } }, update: data, create: { tenantId, accountId, ...data },
        });
        await auditCredit(tx, tenantId, actorId, accountId, 'account.credit_profile_updated', {
          accountId, before: before ? {
            currency: before.currency, creditLimit: before.creditLimit?.toString() ?? null,
            maxOverdueDays: before.maxOverdueDays, holdStatus: before.holdStatus,
            overrideUntil: before.overrideUntil?.toISOString() ?? null,
          } : null, after: data,
        });
        return saved;
      });
    },
    listHolds(tenantId: string, query: { accountId?: string; status?: string; page: number; limit: number }) {
      const { page, limit, ...where } = query;
      return prisma.creditHoldRecord.findMany({
        where: { tenantId, ...where }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit, skip: (page - 1) * limit,
      });
    },
    async retry(tenantId: string, id: string) {
      const hold = await prisma.creditHoldRecord.findFirst({ where: { tenantId, id, status: 'OPEN' } });
      if (!hold) throw new NotFoundError('Open credit hold', id);
      const approvalRequestId = await dispatchCreditHold(prisma, tenantId, id);
      if (!approvalRequestId) throw new NexusError('CREDIT_DISPATCH_PENDING',
        'Approval unavailable. Check the finance.credit_hold policy and retry. The hold remains open.', 503);
      return { id, approvalRequestId };
    },
  };
}
