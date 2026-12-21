import { externalProvidersEnabled, jurisdictionEnabled, providerEnabled } from '../lib/external-providers.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { EngineContext } from '@nexus/domain-core';
import { callInternalService, NexusError, NotFoundError } from '@nexus/service-utils';
import type { Invoice, Quote, Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import type { createCommercialRecordsUseCase } from './commercial-records.use-case.js';
import { clearForCheckout, checkoutLink } from './whatsapp-checkout.js';

const hex = z.string().regex(/^[a-f0-9]{64}$/);
export const approvalBody = z.object({
  quoteHash: hex, senderE164: z.string().regex(/^\+[1-9]\d{7,14}$/), messageId: z.string().min(1).max(256),
  approvedAt: z.string().datetime({ offset: true }), otpVerified: z.literal(true),
  provider: z.enum(['MOYASAR', 'TAP']).optional(), legalEntityId: z.string().min(1).optional(),
}).strict();
type Approval = z.infer<typeof approvalBody>;
type Commercial = ReturnType<typeof createCommercialRecordsUseCase>;
type Billing = {
  createInvoiceFromOrder(tenantId: string, orderId: string, options: { dueDate?: string }, actorId: string): Promise<Invoice>;
  sendInvoice(tenantId: string, invoiceId: string, actorId: string): Promise<Invoice>;
};

function assertInvoiceMatches(quote: Quote, invoice: Invoice) {
  check(invoice.accountId === quote.accountId && invoice.currency === quote.currency &&
    invoice.total.toString() === quote.total.toString() &&
    invoice.taxAmount.toString() === quote.taxAmount.toString() &&
    JSON.stringify(invoice.lineItems) === JSON.stringify(quote.lineItems),
  'Invoice terms have changed since approval.');
}

function check(valid: unknown, message: string): asserts valid {
  if (!valid) throw new NexusError('WHATSAPP_COMMERCE_CONFLICT', message, 409);
}

// Only commercial terms and the recipient identify a revision. The status and
// optimistic-lock version change during acceptance and conversion.
export function quoteDigest(q: Quote, recipientPhone: string) {
  const { tenantId, id, accountId, contactId, quoteNumber, currency, subtotal, taxAmount, total, discountAmount,
    validUntil, expiresAt, terms, paymentTerms, lineItems, customFields, buyerTaxReg, dueDate, sentAt } = q;
  return createHash('sha256').update(JSON.stringify({
    tenantId, id, accountId, contactId, recipientPhone, quoteNumber, currency, subtotal, taxAmount, total, discountAmount,
    validUntil, expiresAt, terms, paymentTerms, lineItems, customFields, buyerTaxReg, dueDate, sentAt,
  })).digest('hex');
}

async function load(prisma: FinancePrisma, tenantId: string, quoteId: string) {
  const quote = await prisma.quote.findFirst({ where: { tenantId, id: quoteId, archivedAt: null, supersededById: null } });
  if (!quote) throw new NotFoundError('Quote', quoteId);
  check(quote.contactId, 'A named quote contact is required.');
  check(!quote.approvalRequired || quote.approvalStatus === 'APPROVED', 'The internal quote approval is incomplete.');
  check(quote.approvalLevel >= quote.requiredApprovalLevel, 'The quote approval tier is incomplete.');
  const { data } = await callInternalService<{ data: {
    id: string; accountId: string; mobileE164?: string; phoneE164?: string;
  } }>({
    service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
    tenantId, path: '/api/v1/internal/contacts/' + encodeURIComponent(quote.contactId),
  });
  const recipientPhone = data.mobileE164 || data.phoneE164;
  check(data.id === quote.contactId && data.accountId === quote.accountId && recipientPhone &&
    /^\+[1-9]\d{7,14}$/.test(recipientPhone), 'The linked customer has no verified recipient.');
  return { quote, recipientPhone, quoteHash: quoteDigest(quote, recipientPhone) };
}

function requireSendable(quote: Quote) {
  check(['SENT', 'VIEWED'].includes(quote.status), 'Only a sent quote can be accepted.');
  check([quote.expiresAt, quote.validUntil].every(d => !d || d.getTime() > Date.now()), 'This quote expired.');
}

export async function commerceSnapshot(prisma: FinancePrisma, tenantId: string, quoteId: string) {
  const { quote, recipientPhone, quoteHash } = await load(prisma, tenantId, quoteId);
  requireSendable(quote);
  return {
    quoteId, recipientPhone, quoteHash, accountId: quote.accountId, contactId: quote.contactId,
    quoteNumber: quote.quoteNumber, currency: quote.currency, total: quote.total.toString(),
  };
}

type Receipt = {
  evidence: Approval; documentUuid: string; legalEntityId: string; provider: 'MOYASAR' | 'TAP';
  orderId?: string; invoiceId?: string; invoiceNumber?: string; clearanceId?: string; paymentUrl?: string;
};

export async function commerceStep(
  prisma: FinancePrisma, commercial: Commercial, billing: Billing, context: EngineContext,
  quoteId: string, step: 'approve' | 'clear' | 'link', input: Approval,
) {
  if (!externalProvidersEnabled()) throw new NexusError('PROVIDER_DISABLED', 'External checkout is disabled.', 503);
  const tenantId = context.audit.actor.tenantId;
  const { quote, recipientPhone, quoteHash } = await load(prisma, tenantId, quoteId);
  check(input.otpVerified && recipientPhone === input.senderE164 && quoteHash === input.quoteHash,
    'The recipient or the approved quote revision has changed.');
  const key = { tenantId, entity: 'whatsapp', entityId: quoteId, action: 'CHECKOUT', idempotencyKey: quoteHash };
  let ledger = await prisma.cpqTransitionLedger.findFirst({ where: key });
  if (!ledger) {
    check(step === 'approve', 'Approval required before checkout.');
    requireSendable(quote);
    const approved = new Date(input.approvedAt);
    check(approved.getTime() <= Date.now() + 60000 && (!quote.sentAt || approved >= quote.sentAt),
      'Approval predates this quote or is in the future.');
    const fields = quote.customFields as Record<string, unknown> | null;
    const entityId = typeof fields?.legalEntityId === 'string' ? fields.legalEntityId : input.legalEntityId;
    const entity = await prisma.legalEntity.findFirst({
      where: { tenantId, isActive: true, ...(entityId ? { id: entityId } : { isDefault: true }) },
    });
    check(entity && entity.complianceDriver !== 'NONE' && (!input.legalEntityId || entity.id === input.legalEntityId),
      'Choose an active legal entity with statutory clearance enabled.');
    const provider = input.provider ?? (entity.countryCode === 'SA' ? 'MOYASAR' : 'TAP');
    if (!jurisdictionEnabled(entity.complianceDriver, entity.countryCode) || !providerEnabled(provider)) {
      throw new NexusError('PROVIDER_DISABLED', 'Tax or payment provider is disabled.', 503);
    }
    const receipt: Receipt = {
      evidence: input, documentUuid: randomUUID(), legalEntityId: entity.id,
      provider,
    };
    // Persist the audit evidence before any commercial transition. The unique
    // CPQ key collapses concurrent redeliveries across processes.
    await prisma.cpqTransitionLedger.createMany({ data: [{
      ...key, status: 'VERIFIED', result: receipt, actorId: quote.contactId, source: 'whatsapp',
      sourceEventId: input.messageId, correlationId: quoteHash, previousStatus: quote.status,
    }], skipDuplicates: true });
    ledger = await prisma.cpqTransitionLedger.findFirstOrThrow({ where: key });
  }
  const receipt = ledger.result as unknown as Receipt;
  const evidence = receipt.evidence;
  check(evidence.messageId === input.messageId && evidence.approvedAt === input.approvedAt &&
    evidence.senderE164 === recipientPhone && evidence.provider === input.provider &&
    evidence.legalEntityId === input.legalEntityId, 'A different acceptance already owns this quote.');

  const where = { id: ledger.id, tenantId };
  const issue = () => ({ orderId: receipt.orderId, invoiceId: receipt.invoiceId, invoiceNumber: receipt.invoiceNumber });
  const clearance = () => ({ ...issue(), clearanceId: receipt.clearanceId, status: 'CLEARED' });
  if (step === 'approve' && receipt.invoiceId) return issue();
  if (step === 'clear' && receipt.clearanceId) return clearance();

  async function claim(from: string, to: string) {
    const prior: Prisma.CpqTransitionLedgerWhereInput[] = [{ status: from }];
    // Local CPQ work can be recovered from committed records. An uncertain
    // external POST must be reconciled instead of silently submitted twice.
    if (from === 'VERIFIED') prior.push({ status: to, updatedAt: { lt: new Date(Date.now() - 180000) } });
    const row = await prisma.cpqTransitionLedger.updateMany({ where: { ...where, OR: prior }, data: { status: to } });
    check(row.count, 'Checkout is incomplete or waiting for provider reconciliation.');
  }
  if (step === 'approve') {
    await claim('VERIFIED', 'APPROVING');
    try {
      const ctx = { ...context, audit: { ...context.audit, actor: { ...context.audit.actor, userId: quote.contactId! } } };
      const meta = { source: 'whatsapp', sourceEventId: input.messageId, correlationId: quoteHash };
      if (quote.status === 'SENT' || quote.status === 'VIEWED') {
        requireSendable(quote);
        await commercial.acceptQuote(ctx, quoteId, meta);
      } else check(['ACCEPTED', 'CONVERTED'].includes(quote.status), 'Quote cannot be converted.');
      const accepted = await prisma.quote.findFirstOrThrow({ where: { tenantId, id: quoteId } });
      check(quoteDigest(accepted, recipientPhone) === quoteHash, 'The approved terms changed during acceptance.');
      const order = accepted.status === 'CONVERTED'
        ? await prisma.salesOrder.findFirstOrThrow({ where: { tenantId, quoteId } })
        : await commercial.convertQuoteToOrder(ctx, quoteId, meta);
      check(order.accountId === quote.accountId && order.currency === quote.currency &&
        order.total.toString() === quote.total.toString() && !['CANCELLED', 'CLOSED'].includes(order.status),
      'Order no longer matches this quote.');
      const invoice = await billing.createInvoiceFromOrder(tenantId, order.id, {
        dueDate: quote.dueDate?.toISOString(),
      }, quote.contactId!);
      assertInvoiceMatches(quote, invoice);
      check(invoice.accountId === order.accountId && invoice.currency === order.currency && invoice.orderId === order.id,
        'The invoice is not linked to the approved order.');
      Object.assign(receipt, { orderId: order.id, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber });
      await prisma.cpqTransitionLedger.update({ where, data: { result: receipt, status: 'INVOICED' } });
      return issue();
    } catch (error) {
      await prisma.cpqTransitionLedger.updateMany({ where: { ...where, status: 'APPROVING' }, data: { status: 'VERIFIED' } });
      throw error;
    }
  }
  check(receipt.invoiceId, 'Invoice required before clearance.');
  const invoice = await prisma.invoice.findFirstOrThrow({ where: {
    tenantId, id: receipt.invoiceId, accountId: quote.accountId, orderId: receipt.orderId,
  } });
  assertInvoiceMatches(quote, invoice);
  check(['DRAFT', 'SENT', 'PARTIAL', 'OVERDUE'].includes(invoice.status), 'Invoice cannot receive payment.');
  if (step === 'clear') {
    await clearForCheckout(prisma, where, receipt, invoice, quote, claim);
    return clearance();
  }
  check(receipt.clearanceId, 'Statutory clearance is required before a payment link.');
  if (receipt.paymentUrl) return { ...clearance(), paymentUrl: receipt.paymentUrl };
  const issued = invoice.status === 'DRAFT'
    ? await billing.sendInvoice(tenantId, invoice.id, quote.contactId!) : invoice;
  assertInvoiceMatches(quote, issued);
  await checkoutLink(prisma, where, receipt, issued, claim);
  return { ...clearance(), paymentUrl: receipt.paymentUrl };
}

export type CheckoutReceipt = Receipt;
