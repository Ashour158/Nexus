/**
 * payment.received -> a Payment in finance, exactly once, even when it arrives
 * before the invoice it belongs to.
 *
 * Against a real database, because the claim is idempotency and idempotency here
 * is two partial unique indexes rather than an in-process map: a redelivered event
 * has to be stopped by the database when two replicas race, and a mock would
 * replace the only thing doing the stopping.
 *
 * The three deliveries are the assertion that matters. One Payment, one
 * attachment, one invoice.paid - and the third, arriving after the attachment,
 * must not attach again or move the invoice's status backwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../../node_modules/.prisma/finance-client/index.js';
import { handlePaymentReceived } from '../payment-received.consumer.js';

const URL = process.env.FINANCE_TEST_DATABASE_URL ?? process.env.FINANCE_DATABASE_URL ?? '';
const TENANT = 'tenant-payment-recon';

const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
let prisma: PrismaClient;

const paymentsFor = (gatewayRef: string) =>
  (prisma as any).payment.findMany({ where: { tenantId: TENANT, gatewayRef } });
const invoicePaidEvents = () =>
  (prisma as any).outboxMessage.count({
    where: { tenantId: TENANT, topic: 'nexus.finance.payments' },
  });

describe('finance records money billing collected, once', () => {
  beforeAll(async () => {
    if (!URL) throw new Error('FINANCE_TEST_DATABASE_URL is not set');
    prisma = new PrismaClient({ datasources: { db: { url: URL } } });
    await (prisma as any).payment.deleteMany({ where: { tenantId: TENANT } });
    await (prisma as any).invoice.deleteMany({ where: { tenantId: TENANT } });
    await (prisma as any).outboxMessage.deleteMany({ where: { tenantId: TENANT } });
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('preserves the ERP settlement date and instrument through replay', async () => {
    const invoice = await (prisma as any).invoice.create({ data: {
      tenantId: TENANT, accountId: 'erp-acct', invoiceNumber: 'INV-ERP-42', status: 'SENT',
      currency: 'EGP', subtotal: '17.05', taxAmount: '0', discountAmount: '0', total: '17.05',
    } });
    const event = {
      tenantId: TENANT, financeInvoiceId: invoice.id, amount: '17.05', currency: 'EGP',
      provider: 'daftra', method: 'CHEQUE', paymentId: 'nx-erp-receipt', paidAt: '2026-09-01T00:00:00Z',
    };
    expect(await handlePaymentReceived(prisma as never, log, event)).toBe('recorded-and-attached');
    expect(await handlePaymentReceived(prisma as never, log, event)).toBe('duplicate');
    const payments = await paymentsFor(event.paymentId);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ method: 'CHECK', paidAt: new Date(event.paidAt), gateway: 'daftra' });
    expect(await invoicePaidEvents()).toBe(1);
  }, 60_000);

  it('three deliveries of the same payment record one Payment and one invoice.paid', async () => {
    const eventsBefore = await invoicePaidEvents();
    const invoice = await (prisma as any).invoice.create({
      data: {
        tenantId: TENANT,
        accountId: 'acct-1',
        invoiceNumber: 'INV-1001',
        externalInvoiceId: 'bill_inv_1',
        status: 'SENT',
        currency: 'USD',
        subtotal: '100.00',
        taxAmount: '0.00',
        discountAmount: '0.00',
        total: '100.00',
      },
    });

    const event = {
      tenantId: TENANT,
      invoiceId: 'bill_inv_1',
      stripeInvoiceId: 'in_stripe_1',
      amount: 100,
      currency: 'USD',
    };

    const first = await handlePaymentReceived(prisma as never, log, event);
    const second = await handlePaymentReceived(prisma as never, log, event);
    const third = await handlePaymentReceived(prisma as never, log, event);

    expect(first).toBe('recorded-and-attached');
    expect(second).toBe('duplicate');
    expect(third).toBe('duplicate');
    await expect(handlePaymentReceived(prisma as never, log, { ...event, amount: 101 })).rejects.toThrow(/conflicts/);
    await expect(handlePaymentReceived(prisma as never, log, {
      ...event, stripeInvoiceId: 'unapplied-unsupported', invoiceId: undefined, currency: 'KWD',
    })).rejects.toThrow(/not enabled for contract or external billing/);
    expect(await paymentsFor('unapplied-unsupported')).toHaveLength(0);

    const payments = await paymentsFor('in_stripe_1');
    expect(payments).toHaveLength(1);
    expect(payments[0].invoiceId).toBe(invoice.id);
    expect(await invoicePaidEvents()).toBe(eventsBefore + 1);

    const after = await (prisma as any).invoice.findUnique({ where: { id: invoice.id } });
    expect(after.status).toBe('PAID');
  }, 60_000);

  it('a payment that arrives before its invoice is recorded unapplied, then attaches', async () => {
    const event = {
      tenantId: TENANT,
      invoiceId: 'bill_inv_2',
      stripeInvoiceId: 'in_stripe_2',
      amount: 250,
      currency: 'USD',
    };

    const before = await handlePaymentReceived(prisma as never, log, event);
    expect(before).toBe('recorded-unapplied');
    const parked = await paymentsFor('in_stripe_2');
    expect(parked).toHaveLength(1);
    expect(parked[0].invoiceId).toBeNull();
    expect(parked[0].status).toBe('PENDING');

    const invoice = await (prisma as any).invoice.create({
      data: {
        tenantId: TENANT,
        accountId: 'acct-2',
        invoiceNumber: 'INV-1002',
        externalInvoiceId: 'bill_inv_2',
        status: 'SENT',
        currency: 'USD',
        subtotal: '250.00',
        taxAmount: '0.00',
        discountAmount: '0.00',
        total: '250.00',
      },
    });

    const attached = await handlePaymentReceived(prisma as never, log, event);
    expect(attached).toBe('attached-existing');
    const payments = await paymentsFor('in_stripe_2');
    expect(payments).toHaveLength(1);
    expect(payments[0].invoiceId).toBe(invoice.id);
    expect(payments[0].status).toBe('COMPLETED');
  }, 60_000);
  it('a part payment leaves the invoice PARTIAL with the rest outstanding, and the second settles it', async () => {
    const invoice = await (prisma as any).invoice.create({
      data: {
        tenantId: TENANT,
        accountId: 'acct-3',
        invoiceNumber: 'INV-1003',
        externalInvoiceId: 'bill_inv_3',
        status: 'SENT',
        currency: 'USD',
        subtotal: '100.00',
        taxAmount: '0.00',
        discountAmount: '0.00',
        total: '100.00',
      },
    });

    const eventsBefore = await invoicePaidEvents();
    const first = await handlePaymentReceived(prisma as never, log, {
      tenantId: TENANT,
      invoiceId: 'bill_inv_3',
      stripeInvoiceId: 'in_stripe_3a',
      amount: 40,
      currency: 'USD',
    });
    expect(first).toBe('recorded-and-attached');

    const partial = await (prisma as any).invoice.findUnique({ where: { id: invoice.id } });
    expect(partial.status).toBe('PARTIAL');
    // 40 in, 60 outstanding. A part payment must never leave a money document PAID.
    expect(Number(partial.paidAmount)).toBe(40);
    // No invoice.paid for a PARTIAL invoice: it is not paid.
    expect(await invoicePaidEvents()).toBe(eventsBefore);

    const second = await handlePaymentReceived(prisma as never, log, {
      tenantId: TENANT,
      invoiceId: 'bill_inv_3',
      stripeInvoiceId: 'in_stripe_3b',
      amount: 60,
      currency: 'USD',
    });
    expect(second).toBe('recorded-and-attached');

    const settled = await (prisma as any).invoice.findUnique({ where: { id: invoice.id } });
    expect(settled.status).toBe('PAID');
    expect(Number(settled.paidAmount)).toBe(100);
    // Exactly one invoice.paid for this invoice, published when it settled.
    expect(await invoicePaidEvents()).toBe(eventsBefore + 1);
  }, 60_000);
});
