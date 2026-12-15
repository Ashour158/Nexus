/**
 * finance's invoice.created -> the billing invoice records which AR document it
 * belongs to.
 *
 * The two invoices have independent ids and independent per-tenant number
 * sequences, so nothing about them can be matched by value: this link is what
 * payment.received carries both ids because of. The assertions are the three
 * outcomes that matter: linked, no link on the event, and a billing invoice this
 * service does not have.
 */
import { describe, expect, it, vi } from 'vitest';
import { handleFinanceInvoiceCreated } from '../finance-invoice.consumer.js';

const log = { info: () => undefined, warn: () => undefined, error: () => undefined };

function prismaWith(count: number) {
  const updateMany = vi.fn(async () => ({ count }));
  return { prisma: { invoice: { updateMany } } as never, updateMany };
}

describe('billing records the finance invoice link', () => {
  it('writes financeInvoiceId on the billing invoice the event names', async () => {
    const { prisma, updateMany } = prismaWith(1);
    const outcome = await handleFinanceInvoiceCreated(prisma, log, {
      tenantId: 'tenant-1',
      invoiceId: 'fin_inv_1',
      billingInvoiceId: 'bill_inv_1',
    });
    expect(outcome).toBe('linked');
    expect(updateMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-1', id: 'bill_inv_1' },
      data: { financeInvoiceId: 'fin_inv_1' },
    });
  });

  it('does nothing when the event carries no billing invoice id', async () => {
    const { prisma, updateMany } = prismaWith(1);
    const outcome = await handleFinanceInvoiceCreated(prisma, log, {
      tenantId: 'tenant-1',
      invoiceId: 'fin_inv_2',
    });
    expect(outcome).toBe('skipped-no-link');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('reports an invoice this service does not have rather than throwing', async () => {
    const { prisma } = prismaWith(0);
    const outcome = await handleFinanceInvoiceCreated(prisma, log, {
      tenantId: 'tenant-1',
      invoiceId: 'fin_inv_3',
      billingInvoiceId: 'bill_missing',
    });
    expect(outcome).toBe('unknown-invoice');
  });
});
