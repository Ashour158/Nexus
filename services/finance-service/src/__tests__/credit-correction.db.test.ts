import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createInvoicesService } from '../services/invoices.service.js';

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL ?? process.env.NEXUS_TEST_FINANCE_DATABASE_URL;
it.skipIf(!url)('allocates and reverses a taxed credit against partially paid AR exactly once', async () => {
  const db = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(db.hostname) ||
      !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(db.pathname)) {
    throw new Error('Expected isolated local finance QA database');
  }
  const raw = new PrismaClient({ datasources: { db: { url: url! } } });
  const tenantId = randomUUID(), accountId = randomUUID();
  const svc = createInvoicesService(raw as unknown as FinancePrisma, {} as never);
  const where = { tenantId };
  try {
    await raw.accountCreditProfile.create({ data: { tenantId, accountId, currency: 'USD', creditLimit: 500 } });
    const { id } = await svc.createInvoice(tenantId, {
      accountId, currency: 'USD', customFields: {}, lineItems: [
        { description: 'One', quantity: 2, unitPrice: 25, discountPercent: 10, taxPercent: 10 },
        { description: 'Two', quantity: 1, unitPrice: 100, discountPercent: 0, taxPercent: 0 },
      ],
    }, 'operator');
    await svc.sendInvoice(tenantId, id, 'operator');
    const receipt = { reference: 'cash', currency: 'USD', method: 'BANK_TRANSFER' as const, amount: 60 };
    await svc.recordPayment(tenantId, id, receipt);
    const credit = { lineIndex: 0, reference: 'CR1', reason: 'Return first line' };
    const post = () => svc.postCredit(tenantId, id, 'operator', credit);
    const [first, replay] = await Promise.all([post(), post()]);
    expect(first.entry.id).toBe(replay.entry.id);
    expect(first.replayed).not.toBe(replay.replayed);
    expect(first.entry.netAmount.toFixed(2)).toBe('45.00');
    expect(first.entry.taxAmount.toFixed(2)).toBe('4.50');
    expect(first.outstandingAmount).toBe('40.00');
    const summary = await svc.listInvoices(tenantId, {}, { page: 1, limit: 5, sortDir: 'desc' });
    expect(summary.balances).toEqual([{ currency: 'USD', outstanding: '40.00', collected: '60.00' }]);
    await expect(svc.postCredit(tenantId, id, 'operator', { ...credit, reference: 'CR2' })).rejects.toThrow(/already/);
    await expect(svc.postCredit(tenantId, id, 'operator', { ...credit, lineIndex: 1 })).rejects.toThrow(/reference/);
    await expect(svc.postCredit(tenantId, id, 'operator', { ...credit, lineIndex: 1, reference: 'CR3' })).rejects.toThrow(/refund/);
    await expect(svc.postCredit(randomUUID(), id, 'operator', credit)).rejects.toThrow();
    await expect(svc.recordPayment(tenantId, id, { ...receipt, reference: 'over', amount: 41 })).rejects.toThrow(/exceeds/);
    const reverse = () => svc.postCredit(tenantId, id, 'operator', {
      reference: 'R1', reason: 'Return withdrawn', reversalOf: first.entry.id,
    });
    expect((await reverse()).outstandingAmount).toBe('89.50');
    expect((await reverse()).replayed).toBe(true);
    expect(await raw.invoiceCredit.count({ where })).toBe(2);
    expect(await raw.payment.count({ where })).toBe(1);
    const events = await raw.outboxMessage.findMany({ where: { tenantId, aggregateId: id } });
    const types = events.map(row => (row.headers as { eventType: string }).eventType);
    expect(types.filter(type => type.startsWith('invoice.credit')).sort()).toEqual(['invoice.credit.reversed', 'invoice.credited']);
  } finally {
    await raw.invoiceCredit.deleteMany({ where });
    await raw.payment.deleteMany({ where });
    await raw.invoice.deleteMany({ where });
    await raw.accountCreditProfile.deleteMany({ where });
    await raw.documentSequence.deleteMany({ where });
    await raw.outboxMessage.deleteMany({ where });
    await raw.$disconnect();
  }
}, 15000);
