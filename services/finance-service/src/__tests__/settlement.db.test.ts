import Fastify from 'fastify';
import { registerSubscriptionsRoutes } from '../routes/subscriptions.routes.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createInvoicesService } from '../services/invoices.service.js';
import { createSettlementService } from '../services/settlement.service.js';
import { createContractsService } from '../services/contracts.service.js';
import { coTermSubscription, generateRenewal } from '../services/renewal-quotes.service.js';
import { createWithholdingService } from '../services/withholding.service.js';
import { evaluateCreditExposure } from '../lib/credit-exposure.js';
import { dispatchCreditHold } from '../use-cases/credit-approval.js';

vi.mock('@nexus/service-utils', async load => {
  const actual = await load<typeof import('@nexus/service-utils')>();
  return {
    ...actual,
    callInternalService: (input: Parameters<typeof actual.callInternalService>[0]) =>
      input.path === '/api/v1/internal/statement-names' ? { data: [{ id: 'seller' }] } : actual.callInternalService(input),
  };
});
vi.mock('@nexus/kafka', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/kafka')>(),
  NexusProducer: class { async publish() {} },
}));
vi.mock('../use-cases/credit-approval.js', () => ({ dispatchCreditHold: vi.fn().mockResolvedValue('approval') }));
const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL;

describe.skipIf(!url)('Settlement on isolated PostgreSQL', () => {
  it('numbers concurrent contracts and preserves fils from signed terms to collection and renewal', async () => {
    const db = new URL(url!);
    if (!/^postgres(ql)?:$/.test(db.protocol) || !['127.0.0.1', 'localhost'].includes(db.hostname) ||
        !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(db.pathname)) throw new Error('Expected loopback test database');
    const raw = new PrismaClient({ datasources: { db: { url: url! } } });
    const prisma = createTenantScopedClient(raw, { onMissingTenant: 'throw' }) as unknown as FinancePrisma;
    const tenantId = randomUUID();
    const contracts = createContractsService(prisma);
    const invoices = createInvoicesService(prisma, {} as never);
    const service = createSettlementService(prisma);
    const accountId = randomUUID(), currency = 'KWD';
    vi.stubEnv('CRM_SERVICE_URL', '');
    try {
      await runInTenantScope({ tenantId }, async () => {
        const contractData = {
          ownerId: 'seller', accountId, currency, lineItems: [], customFields: {},
          name: 'Annual service', totalValue: 12.345, autoRenew: false,
          startDate: '2026-01-01T00:00:00.000Z', endDate: '2027-01-01T00:00:00.000Z',
        };
        const prefix = 'CTR-' + new Date().getUTCFullYear() + '-';
        await prisma.contract.create({ data: { ...contractData, tenantId, contractNumber: prefix + '000047', deletedAt: new Date() } });
        const create = () => contracts.createContract(tenantId, contractData, 'maker');
        const [one, two] = await Promise.all([create(), create()]);
        expect([one.contractNumber, two.contractNumber].sort()).toEqual([prefix + '000048', prefix + '000049']);
        await expect(contracts.updateContract(tenantId, one.id, { currency: 'USD' })).rejects.toThrow(/exactly/);
        await expect(contracts.signContract(tenantId, one.id, { signedById: 'maker', expectedVersion: one.version })).rejects.toThrow(/different/);
        await contracts.signContract(tenantId, one.id, { signedById: 'signer', expectedVersion: one.version });
        await expect(contracts.updateContract(tenantId, one.id, { accountId: 'another' })).rejects.toThrow(/draft/);
        const product = await prisma.product.create({ data: { tenantId, sku: 'addon', name: 'Add-on', listPrice: '1.005', currency } });
        const amendment = await coTermSubscription(prisma, tenantId, 'seller', one.id, {
          productId: product.id, quantity: 1, planName: product.name, unitPrice: '1.005', billingPeriod: 'MONTHLY',
          billingPeriodStart: contractData.startDate, effectiveDate: '2026-12-01T00:00:00.000Z',
        });
        expect(amendment.charge).toBe('1.005');
        const { subscription } = amendment;
        expect(subscription.mrr.toFixed(3)).toBe('1.005');
        expect(subscription.arr.toFixed(3)).toBe('12.060');
        const bill = { accountId, currency, subscriptionId: subscription.id, customFields: {},
          lineItems: [{ description: 'December service', quantity: 1, unitPrice: 1.005, taxPercent: 5, discountPercent: 0 }] };
        await expect(invoices.createInvoice(tenantId, { ...bill, contractId: two.id }, 'seller')).rejects.toThrow(/subscription/);
        await expect(invoices.createInvoice(tenantId, { ...bill, accountId: 'other' }, 'seller')).rejects.toThrow(/subscription/);
        const draft = await invoices.createInvoice(tenantId, bill, 'seller');
        expect(draft.contractId).toBe(one.id);
        expect(draft.total.toFixed(3)).toBe('1.055');
        await invoices.sendInvoice(tenantId, draft.id, 'seller');
        const payer = { tenantId, actorId: 'seller', invoiceId: draft.id };
        const proof = await service.submitProof(payer, { amount: '1.055', currency, reference: 'wire-fils',
          attachment: { storageKey: 'qa/receipt', fileName: 'receipt.pdf' } });
        const reviewer = { ...payer, actorId: 'finance' };
        await service.reviewProof(reviewer, proof.id, 'VERIFY');
        expect((await service.detail(reviewer)).outstandingAmount).toBe('0.000');
        expect((await invoices.getInvoiceById(tenantId, draft.id))?.status).toBe('PAID');
        await prisma.contract.update({ where: { id_tenantId: { id: one.id, tenantId } }, data: { renewalDealId: 'deal' } });
        const renew = () => generateRenewal(prisma, tenantId, 'seller', one.id, new Date('2026-12-15'));
        const [quote, replay] = await Promise.all([renew(), renew()]);
        expect(quote.id).toBe(replay.id);
        expect(quote.total.toFixed(3)).toBe('24.405');
        expect(await prisma.outboxMessage.count({ where: { tenantId, eventType: 'contract.renewing' } })).toBe(1);
        const stale = await invoices.createInvoice(tenantId, bill, 'seller');
        await expect(contracts.updateContract(tenantId, one.id, { status: 'TERMINATED' })).rejects.toThrow(/termination/);
        await expect(contracts.terminateContract(tenantId, one.id)).rejects.toThrow(/subscriptions/);
        const app = Fastify();
        app.addHook('onRequest', async req => {
          req.user = { tenantId, sub: 'finance', permissions: ['invoices:update'] } as never;
        });
        try {
          await registerSubscriptionsRoutes(app, prisma);
          for (let attempt = 0; attempt < 2; attempt++) {
            const reply = await app.inject({ method: 'POST', url: '/api/v1/subscriptions/' + subscription.id + '/cancel',
              payload: { reason: 'Contract ending' } });
            expect(reply.statusCode, reply.body).toBe(200);
            expect(reply.json().data.status).toBe('CANCELLED');
          }
        } finally { await app.close(); }
        expect(await prisma.outboxMessage.count({ where: { tenantId, eventType: 'subscription.cancelled' } })).toBe(1);
        const terminated = await contracts.terminateContract(tenantId, one.id);
        expect(terminated.status).toBe('TERMINATED');
        expect((await contracts.terminateContract(tenantId, one.id)).version).toBe(terminated.version);
        await expect(invoices.sendInvoice(tenantId, stale.id, 'seller')).rejects.toThrow(/active subscription/);
      });
    } finally {
      vi.unstubAllEnvs();
      await runInTenantScope({ tenantId }, async () => {
        const where = { tenantId };
        await prisma.outboxMessage.deleteMany({ where });
        await prisma.cpqTransitionLedger.deleteMany({ where });
        await prisma.quoteRevision.deleteMany({ where });
        await prisma.quote.deleteMany({ where });
        await prisma.quoteNumberConfig.deleteMany({ where });
        await prisma.paymentProof.deleteMany({ where });
        await prisma.payment.deleteMany({ where });
        await prisma.invoice.deleteMany({ where });
        await prisma.subscription.deleteMany({ where });
        await prisma.product.deleteMany({ where });
        await prisma.contract.deleteMany({ where });
        await prisma.documentSequence.deleteMany({ where });
      });
      await raw.$disconnect();
    }
  }, 30000);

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
