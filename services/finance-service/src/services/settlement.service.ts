import { Money as Decimal, storable, precision, checkDocumentCurrency } from '../lib/settlement-engine.js';
import { TOPICS } from '@nexus/kafka';
import { OutboxWriter } from '@nexus/outbox';
import { BusinessRuleError, ConflictError, NotFoundError, currentInternalServiceToken } from '@nexus/service-utils';
import { type Invoice, type PdcInstrument, Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { lockCredit } from '../use-cases/credit-ledger.js';
import { dispatchCreditHold, openBounceHold } from '../use-cases/credit-gate.js';
import { applyLockedReceipt, lockInvoice } from './receipt-ledger.js';
import { balances } from './withholding.service.js';

interface Actor { tenantId: string; invoiceId: string; actorId: string }
interface Tender { currency: string; amount: string }
interface Wire extends Tender {
  reference: string;
  attachment: { storageKey: string; fileName: string; contentType?: string; sizeBytes?: number };
}
interface Cheque extends Tender {
  bankName: string; chequeNumber: string; drawerName: string; issueDate: string; maturityDate: string;
}
type Target = 'DEPOSITED' | 'CLEARED' | 'BOUNCED' | 'REPLACED';

export function validateTender(invoice: Invoice, data: Tender) {
  checkDocumentCurrency(invoice.currency);
  if (!['SENT', 'OVERDUE', 'PARTIAL'].includes(invoice.status)) {
    throw new BusinessRuleError('An issued invoice with a balance is required.');
  }
  if (data.currency !== invoice.currency) throw new BusinessRuleError('Settlement currency must match the invoice');
  const amount = new Decimal(data.amount);
  storable(amount, invoice.currency);
  if (!amount.isFinite() || amount.lte(0) || amount.dp() > precision(invoice.currency) || amount.gt(balances(invoice).outstandingAmount)) {
    throw new BusinessRuleError('Amount must be positive, to the cent and within the outstanding balance.');
  }
}

export function validateTransition(pdc: Pick<PdcInstrument, 'status' | 'maturityDate'>, target: Target, now: Date) {
  if (target === 'DEPOSITED') {
    if (pdc.status !== 'RECEIVED') throw new BusinessRuleError('Only a received cheque can be deposited');
    if (pdc.maturityDate > now) throw new BusinessRuleError('This cheque has not matured');
  } else if (pdc.status !== 'DEPOSITED') {
    throw new BusinessRuleError('Only a deposited cheque can be cleared, replaced or bounced');
  }
}

async function accountOwner(prisma: FinancePrisma, ctx: Actor) {
  const row = await prisma.invoice.findFirst({
    where: { tenantId: ctx.tenantId, id: ctx.invoiceId },
    select: { accountId: true, order: { select: { ownerId: true } } },
  });
  if (!row) throw new NotFoundError('Invoice', ctx.invoiceId);
  const crm = process.env.CRM_SERVICE_URL;
  if (crm) {
    const res = await fetch(crm + '/api/v1/internal/accounts/' + encodeURIComponent(row.accountId), {
      headers: { 'x-tenant-id': ctx.tenantId, 'x-service-token': currentInternalServiceToken() },
      signal: AbortSignal.timeout(3000),
    }).catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) as
      { data?: { id?: string; ownerId?: string } } | null : null;
    if (body?.data?.id === row.accountId && body.data.ownerId) return { accountId: row.accountId, owner: body.data.ownerId };
  }
  return { accountId: row.accountId, owner: row.order?.ownerId };
}

export function createSettlementService(prisma: FinancePrisma) {
  const outbox = new OutboxWriter(prisma as never);

  async function notify(tx: Prisma.TransactionClient, ctx: Actor, recipientId: string,
    recordId: string, action: string, message: string) {
    await outbox.schedule(tx as never, {
      topic: TOPICS.NOTIFICATIONS, tenantId: ctx.tenantId, aggregateId: recordId,
      correlationId: [action, recordId, recipientId].join(':'),
      headers: { eventType: 'notification.requested', source: 'finance-service', tenantId: ctx.tenantId },
      payload: {
        recipientId, channel: 'in_app', title: 'Invoice settlement', message,
        entityType: 'Invoice', entityId: ctx.invoiceId, actionUrl: '/invoices/' + ctx.invoiceId,
        metadata: { recordId, action, actorId: ctx.actorId },
      },
    });
  }

  return {
    async detail({ tenantId, invoiceId }: Actor) {
      const row = await prisma.invoice.findFirst({
        where: { tenantId, id: invoiceId },
        include: { proofs: { orderBy: { createdAt: 'desc' } }, cheques: { orderBy: { createdAt: 'desc' } } },
      });
      if (!row) throw new NotFoundError('Invoice', invoiceId);
      return { ...balances(row), proofs: row.proofs, cheques: row.cheques };
    },

    submitProof(ctx: Actor, data: Wire) {
      const { tenantId, invoiceId, actorId } = ctx;
      return prisma.$transaction(async tx => {
        const invoice = await lockInvoice(tx, tenantId, invoiceId);
        const existing = await tx.paymentProof.findFirst({ where: { tenantId, reference: data.reference } });
        if (existing) {
          const attachment = existing.attachment as Record<string, unknown>;
          if (existing.invoiceId !== invoiceId || existing.submittedBy !== actorId ||
              !existing.amount.eq(data.amount) || existing.currency !== data.currency ||
              attachment.storageKey !== data.attachment.storageKey || attachment.fileName !== data.attachment.fileName ||
              attachment.contentType !== data.attachment.contentType || attachment.sizeBytes !== data.attachment.sizeBytes) {
            throw new ConflictError('PaymentProof', 'wire reference already submitted with different details');
          }
          return existing;
        }
        validateTender(invoice, data);
        if (await tx.payment.findFirst({ where: { tenantId, invoiceId, reference: data.reference } })) {
          throw new ConflictError('Payment', 'reference already recorded');
        }
        return tx.paymentProof.create({ data: { ...data, tenantId, invoiceId, submittedBy: actorId } });
      });
    },

    reviewProof(ctx: Actor, proofId: string, decision: 'VERIFY' | 'REJECT', reason?: string) {
      const { tenantId, invoiceId, actorId } = ctx;
      return prisma.$transaction(async tx => {
        const invoice = await lockInvoice(tx, tenantId, invoiceId);
        const proof = await tx.paymentProof.findFirst({ where: { id: proofId, tenantId, invoiceId } });
        if (!proof) throw new NotFoundError('PaymentProof', proofId);
        const status = decision === 'VERIFY' ? 'VERIFIED' : 'REJECTED';
        if (proof.status === status) return proof;
        if (proof.status !== 'PENDING_FINANCE_VERIFICATION') throw new ConflictError('PaymentProof', 'already reviewed');
        if (proof.submittedBy === actorId) throw new BusinessRuleError('A different finance reviewer must verify the proof');
        if (status === 'REJECTED' && !reason?.trim()) throw new BusinessRuleError('Enter a reason for rejection');
        let paymentId: string | undefined;
        if (status === 'VERIFIED') {
          const { payment } = await applyLockedReceipt(tx, outbox, invoice, {
            method: 'WIRE', amount: proof.amount.toString(), currency: proof.currency,
            reference: proof.reference, notes: 'Wire proof ' + proofId + ' verified by ' + actorId,
          });
          if ('replayed' in payment) throw new ConflictError('Payment', 'reference already reconciled');
          paymentId = payment.id;
        }
        const reviewed = await tx.paymentProof.update({
          where: { id: proofId, tenantId },
          data: { status, reviewedBy: actorId, reviewedAt: new Date(), reason, paymentId },
        });
        await notify(tx, ctx, proof.submittedBy, proofId, 'proof.' + status.toLowerCase(),
          invoice.invoiceNumber + ' wire proof ' + status.toLowerCase() + (reason ? ': ' + reason : ''));
        return reviewed;
      });
    },

    receiveCheque(ctx: Actor, data: Cheque) {
      const { tenantId, invoiceId, actorId } = ctx;
      const issueDate = new Date(data.issueDate);
      const maturityDate = new Date(data.maturityDate);
      if (issueDate > maturityDate) throw new BusinessRuleError('Cheque maturity cannot precede issue');
      return prisma.$transaction(async tx => {
        const invoice = await lockInvoice(tx, tenantId, invoiceId);
        const prior = await tx.pdcInstrument.findFirst({
          where: { tenantId, bankName: data.bankName, chequeNumber: data.chequeNumber },
        });
        if (prior) {
          if (prior.invoiceId !== invoiceId || prior.currency !== data.currency || !prior.amount.eq(data.amount) ||
              prior.drawerName !== data.drawerName || +prior.issueDate !== +issueDate || +prior.maturityDate !== +maturityDate) {
            throw new ConflictError('PdcInstrument', 'cheque number already used with different details');
          }
          return prior;
        }
        validateTender(invoice, data);
        return tx.pdcInstrument.create({ data: { ...data, tenantId, invoiceId, receivedBy: actorId, issueDate, maturityDate } });
      });
    },

    async transition(ctx: Actor, chequeId: string, status: Target, reason?: string) {
      const { tenantId, invoiceId, actorId } = ctx;
      if (['BOUNCED', 'REPLACED'].includes(status) && !reason?.trim()) throw new BusinessRuleError('A reason is required');
      const account = status === 'BOUNCED' ? await accountOwner(prisma, ctx) : null;
      const owner = account?.owner;
      const result = await prisma.$transaction(async tx => {
        // Match the credit gate lock order before reopening exposure.
        if (account) await lockCredit(tx, tenantId, account.accountId);
        const invoice = await lockInvoice(tx, tenantId, invoiceId);
        const cheque = await tx.pdcInstrument.findFirst({ where: { id: chequeId, tenantId, invoiceId } });
        if (!cheque) throw new NotFoundError('PdcInstrument', chequeId);
        if (cheque.status === status) return { cheque };
        const now = new Date();
        validateTransition(cheque, status, now);
        const amount = cheque.amount.toString();
        const pending = new Decimal(invoice.pendingChequeAmount.toString());
        const deposit = status === 'DEPOSITED';
        if (deposit) validateTender(invoice, { amount, currency: cheque.currency });
        const next = deposit ? pending.plus(amount) : pending.minus(amount);
        if (next.lt(0)) throw new BusinessRuleError('Cheque reservation is missing. Reconcile this invoice.');
        const adjusted = await tx.invoice.update({
          where: { tenantId, id: invoiceId }, data: { pendingChequeAmount: next.toFixed(precision(invoice.currency)) },
        });
        let paymentId: string | undefined;
        let holdId: string | undefined;
        if (status === 'CLEARED') {
          const { payment } = await applyLockedReceipt(tx, outbox, adjusted, {
            amount, currency: cheque.currency, method: 'CHECK', reference: 'pdc:' + chequeId,
            notes: 'Cleared cheque ' + cheque.chequeNumber + ' by ' + actorId,
          });
          if ('replayed' in payment) throw new ConflictError('Payment', 'cheque already reconciled');
          paymentId = payment.id;
        } else if (status === 'BOUNCED') {
          holdId = await openBounceHold(tx, { tenantId, accountId: invoice.accountId, invoiceId, pdcId: chequeId,
            actorId, amount, currency: cheque.currency });
          await outbox.schedule(tx as never, {
            topic: TOPICS.PAYMENTS, tenantId, aggregateId: chequeId, correlationId: 'pdc.bounced:' + chequeId,
            headers: { eventType: 'pdc.bounced', source: 'finance-service', tenantId },
            payload: { pdcId: chequeId, invoiceId, holdId, accountId: invoice.accountId, actorId,
              amount, currency: cheque.currency, reason, accountOwnerId: owner ?? null },
          });
          const recipients = new Set([owner, cheque.receivedBy, cheque.depositedBy, actorId]);
          for (const recipient of recipients) {
            if (recipient) await notify(tx, ctx, recipient, chequeId, 'pdc.bounced',
              'Cheque ' + cheque.chequeNumber + ' bounced on ' + invoice.invoiceNumber +
              '. Reopened ' + cheque.currency + ' ' + amount + '. Credit hold ' + holdId + '.');
          }
        }
        const updated = await tx.pdcInstrument.update({
          where: { tenantId, id: chequeId },
          data: deposit ? { status, depositedBy: actorId, depositedAt: now } :
            { status, resolvedBy: actorId, resolvedAt: now, paymentId, reason },
        });
        return { cheque: updated, holdId };
      });
      if (result.holdId) await dispatchCreditHold(prisma, tenantId, result.holdId);
      return result.cheque;
    },
  };
}
