import { z } from 'zod';
import { TOPICS } from '@nexus/kafka';
import type { OutboxWriter } from '@nexus/outbox';
import { ConflictError } from '@nexus/service-utils';
import type { Invoice, Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import { check, checkDocumentCurrency, precision, Money } from '../lib/settlement-engine.js';
import { balances } from './withholding.service.js';

const reason = z.string().trim().min(3).max(500);
const reference = z.string().trim().min(1).max(120);
export const creditCommand = z.union([
  z.object({ reference, reason, lineIndex: z.number().int().nonnegative() }).strict(),
  z.object({ reference, reason, reversalOf: z.string().min(1).max(120) }).strict(),
]);

// Rebuild each issued line using the invoice rounding convention. CPQ lines
// already carry their discounted total and tax. Never infer a tax allocation
// from the document average or trust an amount supplied by the operator.
export function creditLines(invoice: Pick<Invoice, 'currency' | 'lineItems' | 'total' | 'taxAmount'>) {
  check(Array.isArray(invoice.lineItems), 'Invoice lacks itemized charges.');
  const lines = invoice.lineItems.map(value => {
    check(value && typeof value === 'object' && !Array.isArray(value), 'Invalid invoice line.');
    const unit = new Money(String(value.unitPrice ?? -1));
    const gross = unit.times(String(value.quantity ?? -1)).toDP(precision(invoice.currency));
    const cpq = value.listPrice != null;
    const net = cpq ? new Money(String(value.lineTotal ?? value.total ?? gross)) :
      gross.minus(gross.times(String(value.discountPercent ?? 0)).div(100).toDP(precision(invoice.currency)));
    const tax = cpq && value.taxAmount != null ? new Money(String(value.taxAmount)) :
      net.times(String(value.taxPercent ?? 0)).div(100).toDP(precision(invoice.currency));
    check(unit.gte(0) && gross.gte(0) && net.gte(0) && tax.gte(0) && net.dp() <= precision(invoice.currency) && tax.dp() <= precision(invoice.currency),
      'Invoice contains unsupported line amounts.');
    return { net, tax };
  });
  const total = lines.reduce((sum, l) => sum.plus(l.net).plus(l.tax), new Money(0));
  const tax = lines.reduce((sum, l) => sum.plus(l.tax), new Money(0));
  check(total.eq(invoice.total.toString()) && tax.eq(invoice.taxAmount.toString()),
    'Invoice lines and tax do not reconcile. Resolve the discrepancy before crediting.');
  return lines;
}

// Caller holds the same invoice row lock used by payments and cheque decisions.
export async function postLockedCredit(tx: Prisma.TransactionClient, outbox: OutboxWriter,
  invoice: Invoice, actorId: string, input: z.infer<typeof creditCommand>) {
  const { id: invoiceId, tenantId, currency } = invoice;
  checkDocumentCurrency(currency);
  const entries = await tx.invoiceCredit.findMany({ where: { tenantId, invoiceId } });
  const reversalOf = 'reversalOf' in input ? input.reversalOf : null;
  const replay = entries.find(row => row.reference === input.reference);
  if (replay) {
    if (replay.reason !== input.reason || replay.reversalOf !== reversalOf ||
        ('lineIndex' in input && replay.lineIndex !== input.lineIndex)) {
      throw new ConflictError('InvoiceCredit', 'reference already used with different details');
    }
    return { entry: replay, replayed: true, ...balances(invoice) };
  }
  check(invoice.issuedAt && (['SENT', 'OVERDUE', 'PARTIAL'].includes(invoice.status) ||
    (reversalOf && invoice.status === 'PAID')), 'Only issued receivables are eligible for a correction.');
  check(!invoice.externalInvoiceId && !invoice.submissionState && !invoice.clearedAt &&
    invoice.withholdingAmount.isZero() && invoice.pendingChequeAmount.isZero(),
    'Reconcile external billing, tax submissions, withholding and deposited cheques before correcting this invoice.');
  // Legacy PAID rows can omit paidAmount. Treat the net as the expected cash
  // and require receipt evidence before reopening any part of the receivable.
  const settled = invoice.status === 'PAID';
  const expectedCash = new Money(invoice.total.toString()).minus(invoice.creditedAmount.toString());
  const paid = new Money(invoice.paidAmount?.toString() ?? (settled ? expectedCash : 0));
  const receipts = await tx.payment.findMany({ where: { tenantId, invoiceId, status: 'COMPLETED' } });
  check(paid.gte(0) && (!settled || paid.eq(expectedCash)) &&
    receipts.every(p => p.currency === currency) &&
    receipts.reduce((n,p) => n.plus(p.amount.toString()), new Money(0)).eq(paid) &&
    entries.every(e => e.currency === currency && new Money(e.netAmount.toString()).plus(e.taxAmount.toString()).eq(e.amount.toString())) &&
    entries.reduce((n,e) => n.plus(e.amount.toString()), new Money(0)).eq(invoice.creditedAmount.toString()),
    'Reconcile receipts and prior credits before posting a correction.');
  const active = entries.filter(e => !e.reversalOf && !entries.some(r => r.reversalOf === e.id));
  const previous = active.find(e => e.id === reversalOf);
  const lineIndex = 'lineIndex' in input ? input.lineIndex : previous?.lineIndex;
  check(lineIndex !== undefined, 'The original credit is absent or already reversed.');
  check(previous || !active.some(e => e.lineIndex === lineIndex), 'This line has already been credited.');
  const line = creditLines(invoice)[lineIndex];
  check(line && line.net.plus(line.tax).gt(0), 'Choose a positive invoice line.');
  check(!previous || (line.net.eq(previous.netAmount.toString()) && line.tax.eq(previous.taxAmount.toString())),
    'Reconcile the credited line and its tax before reversing this credit.');
  const net = previous ? new Money(previous.netAmount.toString()).neg() : line.net;
  const tax = previous ? new Money(previous.taxAmount.toString()).neg() : line.tax;
  const amount = net.plus(tax);
  const credited = amount.plus(invoice.creditedAmount.toString());
  const remaining = new Money(invoice.total.toString()).minus(paid).minus(credited);
  check(credited.gte(0) && remaining.gte(0), 'This line exceeds open AR. A separate refund is required.');
  const entry = await tx.invoiceCredit.create({ data: {
    tenantId, invoiceId, actorId, currency, lineIndex, reversalOf, reference: input.reference, reason: input.reason,
    netAmount: net.toFixed(precision(currency)), taxAmount: tax.toFixed(precision(currency)), amount: amount.toFixed(precision(currency)),
  } });
  const now = new Date();
  const status = remaining.isZero() ? 'PAID' : paid.gt(0) ? 'PARTIAL' :
    invoice.dueDate && invoice.dueDate < now ? 'OVERDUE' : 'SENT';
  const updated = await tx.invoice.update({ where: { id: invoiceId, tenantId },
    data: {
      ...(settled && invoice.paidAmount == null && { paidAmount: paid.toFixed(precision(currency)) }),
      creditedAmount: credited.toFixed(precision(currency)), status, paidAt: remaining.isZero() ? now : null,
    } });
  await outbox.schedule(tx as never, {
    topic: TOPICS.INVOICES, tenantId, aggregateId: invoiceId, correlationId: 'invoice.credit:' + entry.id,
    headers: { eventType: previous ? 'invoice.credit.reversed' : 'invoice.credited', source: 'finance-service', tenantId },
    payload: { invoiceId, accountId: invoice.accountId, creditId: entry.id, reversalOf, lineIndex, actorId,
      currency, net: net.toFixed(precision(currency)), tax: tax.toFixed(precision(currency)), amount: amount.toFixed(precision(currency)), outstanding: remaining.toFixed(precision(currency)) },
  });
  return { entry, replayed: false, ...balances(updated) };
}
