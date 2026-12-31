import { RecordPaymentSchema } from '@nexus/validation';
import { describe, expect, it, vi } from 'vitest';
import { runInAmbientTransaction } from '@nexus/shared-types';
import { BusinessRuleError } from '@nexus/service-utils';
import { createInvoicesService } from '../invoices.service.js';

/**
 * Invoice states, at the service boundary.
 *
 * The lifecycle table is only worth having if the routes actually consult it.
 * These tests drive `createInvoicesService` with a fake Prisma client and assert
 * that the illegal moves are refused *before* a row is written — the exact hole
 * `updateInvoice` used to have, where `data.status` was copied straight onto the
 * invoice.
 */

const TENANT = 'tenant_inv';

function invoiceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv_1',
    tenantId: TENANT,
    invoiceNumber: 'INV-2026-000001',
    accountId: 'acc_1',
    orderId: null,
    status: 'DRAFT',
    currency: 'EGP',
    issueDate: new Date('2026-12-01T00:00:00Z'),
    dueDate: new Date('2026-12-31T00:00:00Z'),
    subtotal: 100,
    discountAmount: 0,
    taxAmount: 14,
    total: 114,
    paidAmount: 0,
    paidAt: null,
    notes: null,
    customFields: {},
    lineItems: [],
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    ...overrides,
  };
}

function fakePrisma(row: ReturnType<typeof invoiceRow>) {
  const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    ...row,
    ...data,
  }));
  const prisma = {
    legalEntity: { findFirst: vi.fn(async () => null) },
    accountCreditProfile: { findFirst: vi.fn(async () => null) },
    withholdingTaxRule: { findMany: vi.fn(async () => []) },    invoice: {
      findFirst: vi.fn(async () => row),
      update,
      create: vi.fn(),
      count: vi.fn(async () => 1),
      findMany: vi.fn(async () => [row]),
    },
    serviceAdvance: { findFirst: vi.fn(async () => null) },
    payment: {
      findMany: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
      create: vi.fn(),
      count: vi.fn(async () => 0),
    },
    // The outbox row is written through the transaction client with a raw
    // INSERT, so whatever the callback receives has to carry $executeRaw.
    $queryRaw: vi.fn(async () => [{ id: row.id }]),
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(),
    update,
  };
  // markPaid opens a transaction and reads and writes through `tx`. This used to
  // hand the callback `{}`, which was enough for code that never opened one: the
  // guard test passed without the write ever happening. The callback now gets a
  // transaction client, so the transaction body runs for real.
  //
  // It has to be a client distinct from the one the service holds, and the
  // transaction has to be published as the ambient one, because that is what
  // production's tenant-scoped client does - and the outbox writer now refuses a
  // row that would commit on the base client. Handing the callback `prisma`
  // itself modelled a path production cannot take.
  prisma.$transaction = vi.fn(async (fn: (tx: typeof prisma) => Promise<unknown>) => {
    const tx = { ...prisma } as typeof prisma;
    return runInAmbientTransaction(tx as never, () => fn(tx));
  });
  return prisma;
}

const producer = { publish: vi.fn(async () => undefined) } as never;

function serviceFor(row: ReturnType<typeof invoiceRow>) {
  const prisma = fakePrisma(row);
  const service = createInvoicesService(prisma as never, producer);
  return { service, prisma };
}

describe('updateInvoice status guard', () => {
  it('refuses DRAFT → PAID because money has not arrived', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ status: 'DRAFT' }));
    await expect(
      service.updateInvoice(TENANT, 'inv_1', { status: 'PAID' } as never)
    ).rejects.toThrow(BusinessRuleError);
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it('refuses to move a PAID invoice back to DRAFT', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ status: 'PAID' }));
    await expect(
      service.updateInvoice(TENANT, 'inv_1', { status: 'DRAFT' } as never)
    ).rejects.toThrow(/is final/);
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it('refuses to reopen a VOID invoice', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ status: 'VOID' }));
    await expect(
      service.updateInvoice(TENANT, 'inv_1', { status: 'SENT' } as never)
    ).rejects.toThrow(/is final/);
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it('refuses to set PARTIAL directly — it is derived from payments', async () => {
    const { service } = serviceFor(invoiceRow({ status: 'SENT' }));
    await expect(
      service.updateInvoice(TENANT, 'inv_1', { status: 'PARTIAL' } as never)
    ).rejects.toThrow(/derived from recorded payments/);
  });

  it('still allows the legal moves and a no-op status', async () => {
    const sent = serviceFor(invoiceRow({ status: 'DRAFT' }));
    await expect(
      sent.service.updateInvoice(TENANT, 'inv_1', { status: 'VOID' } as never)
    ).resolves.toBeTruthy();

    const same = serviceFor(invoiceRow({ status: 'SENT' }));
    await expect(
      same.service.updateInvoice(TENANT, 'inv_1', { status: 'SENT' } as never)
    ).resolves.toBeTruthy();
  });

  it('leaves a status-less update alone', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ status: 'DRAFT' }));
    await service.updateInvoice(TENANT, 'inv_1', { notes: 'net 30' } as never);
    expect(prisma.invoice.update).toHaveBeenCalledTimes(1);
  });
});

describe('send / void / markPaid guards', () => {
  it('sends only a draft', async () => {
    const draft = serviceFor(invoiceRow({ status: 'DRAFT' }));
    await expect(draft.service.sendInvoice(TENANT, 'inv_1')).resolves.toBeTruthy();

    const paid = serviceFor(invoiceRow({ status: 'PAID' }));
    await expect(paid.service.sendInvoice(TENANT, 'inv_1')).rejects.toThrow(
      /Only draft invoices can be sent/
    );
  });

  it('refuses to void a paid invoice', async () => {
    const { service } = serviceFor(invoiceRow({ status: 'PAID' }));
    await expect(service.voidInvoice(TENANT, 'inv_1')).rejects.toThrow(/Cannot void a paid invoice/);
  });

  it('refuses to mark a draft paid without a payment', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ status: 'DRAFT' }));
    await expect(service.markPaid(TENANT, 'inv_1')).rejects.toThrow(/allowed from DRAFT/);
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it('marks a sent invoice paid', async () => {
    const { service } = serviceFor(invoiceRow({ status: 'SENT' }));
    const updated = await service.markPaid(TENANT, 'inv_1');
    expect(updated.status).toBe('PAID');
  });
});

describe('public API payment capture', () => {
  const capture = {
    amount: 14, currency: 'EGP', method: 'WIRE', reference: 'wire-1',
    gateway: 'PUBLIC_API', gatewayRef: 'approval-1',
  } as const;

  it('blocks new public receipts on an uncollectible invoice without preventing manual recovery', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ status: 'UNCOLLECTIBLE' }));
    await expect(service.recordPayment(TENANT, 'inv_1', capture)).rejects.toThrow(BusinessRuleError);
    expect(prisma.payment.create).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();

    await service.recordPayment(TENANT, 'inv_1', { amount: 14, currency: 'EGP', method: 'WIRE' });
    expect(prisma.payment.create).toHaveBeenCalledTimes(1);
  });

  it.each(['SENT', 'OVERDUE', 'PARTIAL'])('accepts a public receipt on a %s invoice', async status => {
    const paidAmount = status === 'PARTIAL' ? 100 : 0;
    const { service, prisma } = serviceFor(invoiceRow({ status, paidAmount }));
    if (paidAmount) {
      prisma.payment.findMany.mockResolvedValue([{ status: 'COMPLETED', amount: paidAmount, currency: 'EGP' }]);
    }
    await service.recordPayment(TENANT, 'inv_1', capture);
    expect(prisma.payment.create).toHaveBeenCalledTimes(1);
    expect(prisma.invoice.update).toHaveBeenCalledTimes(1);
  });

  it('replays a completed public receipt after the invoice has been paid', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ status: 'PAID', paidAmount: 114 }));
    const receipt = { ...capture, amount: 114 };
    prisma.payment.findMany.mockResolvedValue([{ ...receipt, id: 'payment-1', status: 'COMPLETED' }]);
    await expect(service.recordPayment(TENANT, 'inv_1', receipt)).resolves.toMatchObject({
      id: 'payment-1', replayed: true,
    });
    expect(prisma.payment.create).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('line-item totals rounding', () => {
  it('rounds each line and the totals to the cent', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ status: 'DRAFT' }));
    await service.updateInvoice(TENANT, 'inv_1', {
      lineItems: [
        { description: 'A', quantity: 3, unitPrice: 33.33, discountPercent: 0, taxPercent: 14 },
        { description: 'B', quantity: 1, unitPrice: 0.07, discountPercent: 0, taxPercent: 14 },
      ],
    } as never);

    const written = prisma.invoice.update.mock.calls[0]?.[0].data as Record<string, unknown>;
    // 33.33 × 3 = 99.99 (tax 13.9986 → 14.00), 0.07 (tax 0.0098 → 0.01)
    expect(Number(written.subtotal)).toBe(100.06);
    expect(Number(written.taxAmount)).toBe(14.01);
    expect(Number(written.total)).toBe(114.07);
  });
});

describe('invoice issuance evidence', () => {
  it('publishes the invoice currency alongside the issued amount for analytics', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ currency: 'AED' }));
    await service.sendInvoice(TENANT, 'inv_1');
    const event = JSON.stringify(prisma.$executeRaw.mock.calls).replaceAll('\\', '');
    expect(event).toContain('invoice.sent');
    expect(event).toContain('"currency":"AED"');
    expect(event).toContain('"total":114');
  });
  it('uses the legal entity selected at issue and keeps the saved name on mutation', async () => {
    const { service, prisma } = serviceFor(invoiceRow());
    const seller = { id: 'first', legalName: 'First', countryCode: 'EG', taxRegistrationNo: 'EG100' };
    prisma.legalEntity.findFirst.mockResolvedValue(seller as never);
    const saved = await service.sendInvoice(TENANT, 'inv_1');
    seller.legalName = 'Second';
    expect(saved.issuerSnapshot).toMatchObject({ id: 'first', legalName: 'First', timeZone: 'Africa/Cairo', taxRegistrationNo: 'EG100' });
  });

  it('settles a five-fil final KWD receipt without accepting fractions of a cent in EGP', async () => {
    const { service, prisma } = serviceFor(invoiceRow({ currency: 'KWD', status: 'PARTIAL', total: '1.005', taxAmount: 0, paidAmount: 1 }));
    prisma.payment.findMany.mockResolvedValue([{ status: 'COMPLETED', amount: 1, currency: 'KWD' }]);
    const payment = RecordPaymentSchema.parse({ amount: 0.005, currency: 'KWD', method: 'WIRE' });
    await service.recordPayment(TENANT, 'inv_1', payment);
    expect(prisma.invoice.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'PAID' }) }));
    const egp = serviceFor(invoiceRow({ status: 'SENT' }));
    await expect(egp.service.recordPayment(TENANT, 'inv_1', { ...payment, currency: 'EGP' })).rejects.toThrow();
  });

  it('timestamps first send without replacing an earlier issue time', async () => {
    const issuedAt = new Date('2026-01-01T12:00:00Z');
    const { service } = serviceFor(invoiceRow({ issuedAt, submissionState: 'CLEARED' }));
    const saved = await service.sendInvoice(TENANT, 'inv_1');
    expect(saved.issuedAt).toEqual(issuedAt);
    expect(saved.sentAt).toBeInstanceOf(Date);
  });
  it.each([{ status: 'SENT' }, { status: 'DRAFT', submissionState: 'SUBMITTING' },
    { status: 'DRAFT', clearedAt: new Date() }])('refuses content edits after posting %o', async row => {
    const { service, prisma } = serviceFor(invoiceRow(row));
    await expect(service.updateInvoice(TENANT, 'inv_1', { notes: 'changed' } as never)).rejects.toThrow('fixed');
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });
  it('writes one void event and refuses to void a tax submission', async () => {
    const { service, prisma } = serviceFor(invoiceRow());
    const saved = await service.voidInvoice(TENANT, 'inv_1');
    expect(saved.voidedAt).toBeInstanceOf(Date);
    expect(JSON.stringify(prisma.$executeRaw.mock.calls)).toContain('invoice.voided');
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const issued = serviceFor(invoiceRow({ submissionState: 'REVIEW' }));
    await expect(issued.service.voidInvoice(TENANT, 'inv_1')).rejects.toThrow('tax submission');
    expect(issued.prisma.invoice.update).not.toHaveBeenCalled();
  });
});

it('blocks issue of an old order invoice with inconsistent source lines', async () => {
  const row=invoiceRow({orderId:'legacy'});
  const { service, prisma } = serviceFor(row);
  Object.assign(prisma,{salesOrder:{findFirst:vi.fn().mockResolvedValue({
    ...row,id:'legacy',status:'CONFIRMED',lineItems:[{quantity:1,unitPrice:50}],
  })}});
  await expect(service.sendInvoice(TENANT,'inv_1')).rejects.toThrow(/reconcile/);
  expect(prisma.invoice.update).not.toHaveBeenCalled();
});
