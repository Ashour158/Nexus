import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import { createInvoicesService } from '../services/invoices.service.js';
import type { FinancePrisma } from '../prisma.js';
import type { NexusProducer } from '@nexus/kafka';

const url = process.env.COMMERCIAL_TEST_FINANCE_URL;

describe.skipIf(!url)('Invoice balances on disposable PostgreSQL', () => {
  it('includes partial and older invoices, splits currencies and respects filters and tenant boundaries', async () => {
    const db = new URL(url!);
    if (!/^postgres(ql)?:$/.test(db.protocol) || !['127.0.0.1', 'localhost'].includes(db.hostname) ||
        !/^\/(qa_|codex_|test_)/.test(db.pathname)) throw new Error('Expected loopback test database');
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
});
