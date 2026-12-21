import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createInvoicesService } from '../services/invoices.service.js';
import { createSettlementService } from '../services/settlement.service.js';
import { createWithholdingService } from '../services/withholding.service.js';
import { evaluateCreditExposure } from '../lib/credit-exposure.js';
import { dispatchCreditHold } from '../use-cases/credit-approval.js';

vi.mock('../use-cases/credit-approval.js', () => ({ dispatchCreditHold: vi.fn().mockResolvedValue('approval') }));
const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL;

describe.skipIf(!url)('Settlement on isolated PostgreSQL', () => {
  it('locks invoices, allocates WHT, verifies wire once, bounces to hold and clears a replacement', async () => {
    const db = new URL(url!);
    if (!/^postgres(ql)?:$/.test(db.protocol) || !['127.0.0.1', 'localhost'].includes(db.hostname) ||
        !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(db.pathname)) throw new Error('Expected loopback test database');
    const raw = new PrismaClient({ datasources: { db: { url: url! } } });
    const prisma = createTenantScopedClient(raw, { onMissingTenant: 'throw' }) as unknown as FinancePrisma;
    const tenantId = randomUUID();
    const sales = 'sales';
    const finance = 'finance';
    const ar = createInvoicesService(prisma, {} as never);
    const service = createSettlementService(prisma);
    const wht = createWithholdingService(prisma);
    vi.stubEnv('CRM_SERVICE_URL', '');
    try {
      await runInTenantScope({ tenantId }, async () => {
        const rule = await wht.create(tenantId, finance, { category: 'Services', ratePercent: '3.0000' });
        const draft = await ar.createInvoice(tenantId, {
          accountId: 'buyer', currency: 'EGP', customFields: { category: 'Services' },
          lineItems: [{ description: 'Annual service', quantity: 2, unitPrice: 500, taxPercent: 14, discountPercent: 10 }],
        }, sales);
        const invoiceId = draft.id;
        const reconcile = async (openArBalance: string, pendingChequeBalance: string, availableCredit: string) => {
          const rows = await prisma.invoice.findMany({ where: { tenantId, accountId: 'buyer' } });
          const snapshot = evaluateCreditExposure({ creditLimit: '1000', currency: 'EGP', maxOverdueDays: null },
            { amount: '0', currency: 'EGP' }, rows, [], [], new Date());
          expect(snapshot).toMatchObject({ openArBalance, pendingChequeBalance, availableCredit });
        };
        expect(draft.withholdingRuleId).toBe(rule.id);
        expect(draft.total.toFixed(2)).toBe('1026.00');
        expect(draft.withholdingAmount.toFixed(2)).toBe('27.00');
        await ar.sendInvoice(tenantId, invoiceId, sales);
        await reconcile('999', '0', '1');
        const submitter = { tenantId, actorId: sales, invoiceId };
        const reviewer = { ...submitter, actorId: finance };
        const proof = { amount: '300.00', currency: 'EGP', reference: 'bank-1',
          attachment: { storageKey: 'qa/receipt', fileName: 'receipt.pdf' } };
        const rejected = await service.submitProof(submitter, { ...proof, reference: 'invalid' });
        await service.reviewProof(reviewer, rejected.id, 'REJECT', 'Unreadable');
        await expect(service.reviewProof(reviewer, rejected.id, 'VERIFY')).rejects.toThrow();
        const pending = await service.submitProof(submitter, proof);
        expect(pending.status).toBe('PENDING_FINANCE_VERIFICATION');
        expect((await service.submitProof(submitter, proof)).id).toBe(pending.id);
        await expect(service.reviewProof(submitter, pending.id, 'VERIFY')).rejects.toThrow(/different finance/);
        expect((await service.detail(reviewer)).outstandingAmount).toBe('999.00');
        const results = await Promise.all([service.reviewProof(reviewer, pending.id, 'VERIFY'),
          service.reviewProof(reviewer, pending.id, 'VERIFY')]);
        expect(results[0].paymentId).toBe(results[1].paymentId);
        expect(await ar.listPayments(tenantId, invoiceId)).toHaveLength(1);
        await reconcile('699', '0', '301');
        const data = { amount: '699', currency: 'EGP', chequeNumber: '0001', bankName: 'QA Bank',
          drawerName: 'QA', issueDate: '2025-01-01', maturityDate: '2025-02-01' };
        const cheque = await service.receiveCheque(reviewer, data);
        await expect(service.transition(reviewer, cheque.id, 'CLEARED')).rejects.toThrow(/deposited/);
        await service.transition(reviewer, cheque.id, 'DEPOSITED');
        expect(await service.detail(reviewer)).toMatchObject({ outstandingAmount: '0.00', pendingChequeAmount: '699.00' });
        expect((await ar.listInvoices(tenantId, {}, { page: 1, limit: 1, sortDir: 'desc' })).balances)
          .toEqual([{ currency: 'EGP', collected: '300.00', outstanding: '0.00' }]);
        await reconcile('0', '699', '301');
        await expect(ar.markPaid(tenantId, invoiceId)).rejects.toThrow(/deposited/);
        await service.transition(reviewer, cheque.id, 'BOUNCED', 'Insufficient funds');
        await service.transition(reviewer, cheque.id, 'BOUNCED', 'Insufficient funds');
        expect((await service.detail(reviewer)).outstandingAmount).toBe('699.00');
        expect(await prisma.creditHoldRecord.count({ where: { tenantId, reason: 'PDC_BOUNCED' } })).toBe(1);
        expect(dispatchCreditHold).toHaveBeenCalledTimes(1);
        expect(await prisma.outboxMessage.count({ where: { tenantId, correlationId: 'pdc.bounced:' + cheque.id } })).toBe(1);
        await reconcile('699', '0', '301');
        const replacement = await service.receiveCheque(reviewer, { ...data, chequeNumber: '0002' });
        await service.transition(reviewer, replacement.id, 'DEPOSITED');
        await service.transition(reviewer, replacement.id, 'CLEARED');
        await service.transition(reviewer, replacement.id, 'CLEARED');
        await reconcile('0', '0', '1000');
        const paid = await ar.getInvoiceById(tenantId, invoiceId);
        expect(paid?.status).toBe('PAID');
        expect(paid?.paidAmount?.toFixed(2)).toBe('999.00');
        expect(paid?.payments).toHaveLength(2);
        await runInTenantScope({ tenantId: 'another' }, async () => {
          await expect(service.detail({ ...reviewer, tenantId: 'another' })).rejects.toThrow();
          expect(await prisma.paymentProof.findFirst({ where: { tenantId: 'another', id: pending.id } })).toBeNull();
        });
      });
    } finally {
      vi.unstubAllEnvs();
      await runInTenantScope({ tenantId }, async () => {
        const where = { tenantId };
        await prisma.outboxMessage.deleteMany({ where });
        await prisma.creditHoldRecord.deleteMany({ where });
        await prisma.accountCreditProfile.deleteMany({ where });
        await prisma.paymentProof.deleteMany({ where });
        await prisma.pdcInstrument.deleteMany({ where });
        await prisma.payment.deleteMany({ where });
        await prisma.invoice.deleteMany({ where });
        await prisma.withholdingTaxRule.deleteMany({ where });
      });
      await raw.$disconnect();
    }
  }, 30000);
});
