import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import { createInvoicesService } from '../services/invoices.service.js';
import type { FinancePrisma } from '../prisma.js';
import type { NexusProducer } from '@nexus/kafka';

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL;

describe.skipIf(!url)('Invoice balances on disposable PostgreSQL', () => {
  it('includes partial and older invoices, splits currencies and respects filters and tenant boundaries', async () => {
    const db = new URL(url!);
    if (!/^postgres(ql)?:$/.test(db.protocol) || !['127.0.0.1', 'localhost'].includes(db.hostname) ||
        !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(db.pathname)) throw new Error('Expected loopback test database');
    const prisma = new PrismaClient({ datasources: { db: { url: url! } } });
    const tenantId = randomUUID();
    const other = randomUUID();
    const base = { tenantId, accountId: 'a1', subtotal: 1000, total: 1000, currency: 'EGP' };
    try {
      await prisma.invoice.createMany({ data: [
        { ...base, invoiceNumber: 'old', status: 'PARTIAL', paidAmount: 400 },
        { ...base, invoiceNumber: 'paid', status: 'PAID' },
        { ...base, invoiceNumber: 'late', status: 'OVERDUE', currency: 'USD', paidAmount: 12.25 },
        { ...base, invoiceNumber: 'void', status: 'VOID' },
        { ...base, invoiceNumber: 'unrelated', status: 'SENT', tenantId: other },
      ] });
      const svc = createInvoicesService(prisma as unknown as FinancePrisma, {} as NexusProducer);
      const page = { page: 2, limit: 1, sortDir: 'desc' as const };
      const all = await svc.listInvoices(tenantId, {}, page);
      expect(all.data).toHaveLength(1);
      expect(all.total).toBe(4);
      expect(all.balances).toEqual([
        { currency: 'EGP', outstanding: '600.00', collected: '1400.00' },
        { currency: 'USD', outstanding: '987.75', collected: '12.25' },
      ]);
      const partial = await svc.listInvoices(tenantId, { status: 'PARTIAL' }, { ...page, page: 1 });
      expect(partial.balances).toEqual([{ currency: 'EGP', outstanding: '600.00', collected: '400.00' }]);
    } finally {
      await prisma.invoice.deleteMany({ where: { tenantId: { in: [tenantId, other] } } });
      await prisma.$disconnect();
    }
  }, 15000);

  it('serializes competing commands and reconciles manual payment with receipts and outbox', async () => {
    const db = new URL(url!);
    if (!/^postgres(ql)?:$/.test(db.protocol) || !['127.0.0.1', 'localhost'].includes(db.hostname) ||
        !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(db.pathname)) throw new Error('Expected loopback test database');
    const prisma = new PrismaClient({ datasources: { db: { url: url! } } });
    const tenantId = randomUUID();
    const svc = createInvoicesService(prisma as unknown as FinancePrisma, {} as NexusProducer);
    const invoice = (invoiceNumber: string) => prisma.invoice.create({
      data: { tenantId, accountId: 'a1', subtotal: 1000, total: 1000, currency: 'EGP', status: 'SENT', invoiceNumber },
    });
    const receipt = { amount: 400, reference: 'bank-01', currency: 'EGP', method: 'BANK_TRANSFER' as const };
    try {
      const { id } = await invoice('partial');
      const same = await Promise.all([svc.recordPayment(tenantId, id, receipt), svc.recordPayment(tenantId, id, receipt)]);
      expect(same[0].id).toBe(same[1].id);
      expect(same.filter(p => p.replayed)).toHaveLength(1);
      await expect(svc.recordPayment(tenantId, id, { ...receipt, amount: 500 })).rejects.toThrow(/reference/);
      await expect(svc.recordPayment(tenantId, id, { ...receipt, amount: 601, reference: 'over' })).rejects.toThrow(/exceeds/);
      await expect(svc.voidInvoice(tenantId, id)).rejects.toThrow(/recorded payments/);
      await expect(svc.updateInvoice(tenantId, id, { status: 'VOID' })).rejects.toThrow(/recorded payments/);
      await svc.markPaid(tenantId, id, 'qa-user');
      expect((await svc.recordPayment(tenantId, id, receipt)).replayed).toBe(true);
      const receipts = await svc.listPayments(tenantId, id);
      expect(receipts.map(p => Number(p.amount)).sort()).toEqual([400, 600]);
      expect(receipts.some(p => p.notes === 'Marked paid manually by qa-user')).toBe(true);
      expect(await prisma.outboxMessage.count({ where: { tenantId, aggregateId: id } })).toBe(1);

      const race = await invoice('race');
      const attempts = await Promise.allSettled(['A', 'B'].map(reference =>
        svc.recordPayment(tenantId, race.id, { ...receipt, reference, amount: 700 })));
      expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
      expect(Number((await svc.getInvoiceById(tenantId, race.id))?.paidAmount)).toBe(700);
      const cancel = await invoice('cancel');
      const voidRace = await Promise.allSettled([
        svc.voidInvoice(tenantId, cancel.id), svc.recordPayment(tenantId, cancel.id, receipt),
      ]);
      expect(voidRace.filter(a => a.status === 'fulfilled')).toHaveLength(1);
      const state = await svc.getInvoiceById(tenantId, cancel.id);
      expect(await svc.listPayments(tenantId, cancel.id)).toHaveLength(state?.status === 'VOID' ? 0 : 1);
    } finally {
      await prisma.outboxMessage.deleteMany({ where: { tenantId } });
      await prisma.payment.deleteMany({ where: { tenantId } });
      await prisma.invoice.deleteMany({ where: { tenantId } });
      await prisma.$disconnect();
    }
  }, 20000);
});
