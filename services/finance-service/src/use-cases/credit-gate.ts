import { Decimal } from 'decimal.js';
import { randomUUID } from 'node:crypto';
import { callInternalService, NexusError } from '@nexus/service-utils';
import { auditCredit, lockCredit } from './credit-ledger.js';
import type { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { evaluateCreditExposure } from '../lib/credit-exposure.js';
import { dispatchCreditHold } from './credit-approval.js';
export { dispatchCreditHold };

type Tx = Prisma.TransactionClient;
interface CreditDocument {
  tenantId: string; accountId: string; actorId?: string | null;
  entityType: 'ORDER' | 'INVOICE' | 'QUOTE'; entityId?: string;
  currency: string; amount: string; orderId?: string; orderAmount?: string; retainOrder?: boolean;
}

async function recordHold(
  tx: Tx, doc: CreditDocument, reason: string, exposureSnapshot: Prisma.InputJsonObject,
) {
  const { tenantId, accountId, entityType } = doc;
  const entityId = doc.entityId ?? randomUUID();
  const requestedBy = doc.actorId ?? 'system';
  const hold = await tx.creditHoldRecord.create({ data: {
    tenantId, accountId, entityType, entityId, reason, requestedBy, exposureSnapshot,
  } });
  await tx.accountCreditProfile.updateMany({
    where: { tenantId, accountId, holdStatus: { not: 'BLOCKED' } },
    data: { holdStatus: 'HOLD', overrideUntil: null },
  });
  await auditCredit(tx, tenantId, requestedBy, hold.id, 'credit_hold.opened', {
    accountId, entityType, entityId, reason, exposureSnapshot,
  });
  return hold.id;
}

/** A bounced instrument always triggers review, even during a temporary override. */
export async function openBounceHold(tx: Tx, input: {
  tenantId: string; accountId: string; invoiceId: string; pdcId: string;
  actorId: string; amount: string; currency: string;
}) {
  const { tenantId, accountId, invoiceId, pdcId, amount, currency } = input;
  await lockCredit(tx, tenantId, accountId);
  await tx.accountCreditProfile.upsert({
    where: { tenantId_accountId: { tenantId, accountId } }, update: { overrideUntil: null },
    create: { tenantId, accountId, currency },
  });
  return recordHold(tx, { ...input, entityType: 'INVOICE', entityId: invoiceId }, 'PDC_BOUNCED', {
    pdcId, invoiceId, currency, requestedAmount: amount, breachReasons: ['PDC_BOUNCED'],
  });
}

// Finance policy takes precedence. Otherwise read the current CRM limit for
// each check rather than persisting a stale copy after the first order.
async function crmCredit(prisma: FinancePrisma, tenantId: string, accountId: string) {
  const baseUrl = process.env.CRM_SERVICE_URL;
  if (!baseUrl) return null;
  const local = await prisma.accountCreditProfile.findFirst({ where: { tenantId, accountId } });
  // An aging snapshot and a bounced instrument both create rows without a policy.
  if (local?.creditLimit != null || local?.holdStatus === 'BLOCKED' || local?.holdStatus === 'HOLD') return undefined;
  const { data } = await callInternalService<{
    data?: { creditLimit?: string | null; currency?: string | null };
  }>({
    service: 'crm-service', tenantId, baseUrl, timeoutMs: 2500,
    path: '/api/v1/internal/accounts/' + encodeURIComponent(accountId),
  });
  if (!data) throw new NexusError('CREDIT_PROFILE_UNAVAILABLE', 'Cannot verify customer credit.', 503);
  return data.creditLimit == null ? null : { currency: data.currency ?? 'USD', creditLimit: data.creditLimit };
}

async function checkCredit(tx: Tx, doc: CreditDocument, fallback: Awaited<ReturnType<typeof crmCredit>>) {
  const { tenantId, accountId } = doc;
  const local = await tx.accountCreditProfile.findFirst({ where: { tenantId, accountId } });
  if (!local && fallback === null) return null;
  const now = new Date();
  if (local?.holdStatus === 'BLOCKED') {
    throw new NexusError('CREDIT_BLOCKED', 'Finance has blocked this account.', 422);
  }
  if (local?.holdStatus === 'HOLD') {
    const open = await tx.creditHoldRecord.findFirst({ where: { tenantId, accountId, status: 'OPEN' } });
    if (!open) throw new NexusError('CREDIT_HOLD', 'Finance must release this account.', 422);
    return open.id;
  }

  if (local?.creditLimit == null && fallback === undefined) {
    throw new NexusError('CREDIT_POLICY_CHANGED', 'Credit policy changed. Retry this document.', 409);
  }
  if (local?.creditLimit == null && fallback && local && local.currency !== fallback.currency) {
    throw new NexusError('CREDIT_CURRENCY_MISMATCH', 'Reconcile the ERP and CRM credit currencies before issuing.', 422);
  }
  const policy = {
    ...local, currency: local?.currency ?? fallback!.currency,
    creditLimit: local?.creditLimit ?? fallback?.creditLimit ?? null,
    maxOverdueDays: local?.maxOverdueDays ?? null,
  };
  if (policy.creditLimit == null && policy.maxOverdueDays == null) return null;
  const invoices = await tx.invoice.findMany({
    where: { tenantId, accountId, status: { not: 'VOID' },
      ...(doc.entityType === 'INVOICE' && doc.entityId ? { id: { not: doc.entityId } } : {}) },
    select: { id: true, status: true, orderId: true, total: true, currency: true, paidAmount: true,
      creditedAmount: true, withholdingAmount: true, pendingChequeAmount: true, dueDate: true },
  });
  const orders = await tx.salesOrder.findMany({
    where: { tenantId, accountId, status: { notIn: ['CANCELLED', 'CLOSED'] },
      ...(doc.entityType === 'ORDER' && doc.entityId && !doc.retainOrder ? { id: { not: doc.entityId } } : {}) },
    select: { id: true, total: true, currency: true },
  });
  const { currency } = policy;
  const rates = await tx.exchangeRate.findMany({
    where: { tenantId, effectiveFrom: { lte: now }, AND: [
      { OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
      { OR: [{ fromCurrency: currency }, { toCurrency: currency }] },
    ] },
    orderBy: [{ effectiveFrom: 'desc' }, { id: 'asc' }],
  });
  const snapshot = evaluateCreditExposure(policy, doc, invoices, orders, rates, now);
  if (!snapshot.breachReasons.length) return null;
  if (local?.overrideUntil && local.overrideUntil > now) {
    // A bounded exception covers a retry up to the exposure actually approved.
    // A larger order or a newly aged invoice must go back to Finance.
    const last = await tx.creditHoldRecord.findFirst({
      where: { tenantId, accountId, status: 'APPROVED_OVERRIDE' },
      orderBy: [{ resolvedAt: 'desc' }, { id: 'desc' }],
    });
    const approved = last?.exposureSnapshot as Partial<typeof snapshot> | null;
    if (approved?.currency === snapshot.currency && approved.projectedExposure != null &&
        new Decimal(snapshot.projectedExposure).lte(approved.projectedExposure) &&
        snapshot.maxOverdueDaysObserved <= (approved.maxOverdueDaysObserved ?? 0) &&
        snapshot.breachReasons.every(reason => approved.breachReasons?.includes(reason))) {
      return null;
    }
  }
  if (!local) await tx.accountCreditProfile.create({ data: { tenantId, accountId, currency } });
  return recordHold(tx, doc, snapshot.breachReasons.join(', '), snapshot);
}

/** Commit the hold OR the business write, never both. Dispatch only after commit. */
export async function withCreditGate<T>(
  prisma: FinancePrisma, document: CreditDocument, execute: (tx: Tx) => Promise<T>,
  findReplay?: (tx: Tx) => Promise<{ value: T } | null>,
): Promise<T> {
  const { tenantId, accountId } = document;
  const fallback = await crmCredit(prisma, tenantId, accountId);
  const outcome = await prisma.$transaction(async tx => {
    await lockCredit(tx, tenantId, accountId);
    // Another worker may have committed while we waited. A replay adds no
    // exposure and must never execute the business write a second time.
    const replay = await findReplay?.(tx);
    if (replay) return { denied: false as const, value: replay.value };
    const holdId = await checkCredit(tx, document, fallback);
    return holdId ? { denied: true as const, holdId } : { denied: false as const, value: await execute(tx) };
  });
  if (!outcome.denied) return outcome.value;
  const approvalRequestId = await dispatchCreditHold(prisma, tenantId, outcome.holdId);
  throw new NexusError('CREDIT_HOLD', approvalRequestId
    ? 'Credit hold opened. Finance approval is required.'
    : 'Credit hold opened. Finance must retry approval dispatch.', 422,
  { holdId: outcome.holdId, approvalRequestId });
}
