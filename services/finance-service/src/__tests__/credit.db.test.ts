import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createTestEngineContext } from '@nexus/domain-core';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';
import { creditProfiles } from '../use-cases/credit-profile.js';
import { handleCreditDecision, resolveCreditHold } from '../use-cases/credit-approval.js';

const approval = vi.hoisted(() => vi.fn(async (request: { method?: string; path?: string }) =>
  request.path?.includes('/internal/accounts/') ? { data: { currency: 'EGP', creditLimit: '100' } } :
  request.method === 'POST' ? { data: { id: 'approval-1' } } : { data: { data: [] } }));
vi.mock('@nexus/service-utils', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/service-utils')>(), callInternalService: approval,
}));

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL;
describe.skipIf(!url)('Credit hold on isolated PostgreSQL', () => {
  it('serializes competing orders, persists one hold, requires a bound decision and rechecks confirmation', async () => {
    const db = new URL(url!);
    if (!/^postgres(ql)?:$/.test(db.protocol) || !['127.0.0.1', 'localhost'].includes(db.hostname) ||
        !/^\/(qa_\w+|nexus_suite_finance_service|nexus_finance)$/.test(db.pathname) ||
        [...db.searchParams.keys()].some(k => !['schema', 'connection_limit'].includes(k))) {
      throw new Error('Expected loopback test database');
    }
    const raw = new PrismaClient({ datasources: { db: { url: url! } } });
    const prisma = createTenantScopedClient(raw, { onMissingTenant: 'throw' }) as unknown as FinancePrisma;
    const tenantId = randomUUID();
    const accountId = randomUUID();
    const ctx = createTestEngineContext({
      audit: { actor: { userId: 'sales', tenantId, roles: [], permissions: [] }, source: 'api', requestId: randomUUID() },
    });
    const profile = creditProfiles(prisma);
    const orders = createCommercialRecordsUseCase({ prisma } as Parameters<typeof createCommercialRecordsUseCase>[0]);
    const order = () => orders.createOrder(ctx, {
      accountId, name: 'QA order', ownerId: 'sales', currency: 'EGP', status: 'DRAFT',
      lineItems: [{ description: 'Credit test', quantity: 1, unitPrice: 60 }], customFields: {}, total: 60, subtotal: 60, taxAmount: 0, discountAmount: 0,
    });
    try {
      await runInTenantScope({ tenantId }, async () => {
        await profile.save(tenantId, accountId, 'manager', { currency: 'EGP', creditLimit: '100', maxOverdueDays: 10 });
        const snapshot = { accountId, currency: 'EGP', externalOpenArBalance: '0', overdueAmount: '0',
          oldestOpenInvoiceDate: null, asOf: new Date() };
        expect(await profile.ingestAging(tenantId, snapshot)).toBe('APPLIED');
        expect(await profile.ingestAging(tenantId, { ...snapshot, externalOpenArBalance: '1000' })).toBe('UNCHANGED');
        expect(await profile.ingestAging(tenantId, { ...snapshot, currency: 'AED' })).toBe('CURRENCY_MISMATCH');
        const attempts = await Promise.allSettled([order(), order()]);
        expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(attempts.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'CREDIT_HOLD' } });
        const rows = await prisma.salesOrder.findMany({ where: { tenantId } });
        expect(rows).toHaveLength(1);
        const holds = await profile.listHolds(tenantId, { limit: 10, page: 1 });
        expect(holds).toHaveLength(1);
        const hold = holds[0]!;
        expect(hold).toMatchObject({
          reason: 'CREDIT_LIMIT', status: 'OPEN', approvalRequestId: 'approval-1',
          exposureSnapshot: { projectedExposure: '120', pendingOrdersBalance: '60' },
        });
        expect(approval).toHaveBeenCalledWith(expect.objectContaining({
          method: 'POST', tenantId, body: expect.objectContaining({ module: 'finance.credit_hold', recordId: hold.id }),
        }));
        await expect(orders.updateOrder(ctx, rows[0]!.id, { status: 'CONFIRMED' }))
          .rejects.toMatchObject({ code: 'CREDIT_HOLD' });
        expect(approval.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1);
        await expect(resolveCreditHold(prisma, tenantId, hold.id, 'sales', { action: 'RELEASED', reason: 'Self' }))
          .rejects.toMatchObject({ code: 'CREDIT_SELF_APPROVAL' });
        await expect(handleCreditDecision(prisma, tenantId, { recordId: hold.id, requestId: 'wrong', actorId: 'manager' }, true))
          .rejects.toMatchObject({ code: 'CREDIT_APPROVAL_MISMATCH' });
        const event = { recordId: hold.id, requestId: 'approval-1', actorId: 'manager' };
        await handleCreditDecision(prisma, tenantId, event, true);
        await handleCreditDecision(prisma, tenantId, event, true);
        expect(await prisma.outboxMessage.count({ where: { tenantId, eventType: 'credit_hold.resolved' } })).toBe(1);
        expect((await profile.get(tenantId, accountId))?.overrideUntil).toBeInstanceOf(Date);
        await expect(order()).resolves.toMatchObject({ total: expect.anything() });
        // A different order that would exceed the approved snapshot needs a fresh decision.
        await expect(order()).rejects.toMatchObject({ code: 'CREDIT_HOLD' });
        const [newHold] = await profile.listHolds(tenantId, { limit: 10, page: 1, status: 'OPEN' });
        await resolveCreditHold(prisma, tenantId, newHold!.id, 'manager', { action: 'RELEASED', reason: 'Recheck terms' });
        await profile.save(tenantId, accountId, 'manager', { currency: 'EGP', creditLimit: '120', maxOverdueDays: 10 });
        // Reconfirmation counts the order once, so equality to the limit succeeds.
        await expect(orders.updateOrder(ctx, rows[0]!.id, { status: 'CONFIRMED' })).resolves.toMatchObject({ status: 'CONFIRMED' });
        await profile.save(tenantId, accountId, 'manager', {
          currency: 'EGP', creditLimit: null, maxOverdueDays: null, holdStatus: 'BLOCKED',
        });
        await expect(order()).rejects.toMatchObject({ code: 'CREDIT_BLOCKED' });
        const erpFirst = randomUUID();
        vi.stubEnv('CRM_SERVICE_URL', 'http://crm.invalid');
        try {
          await profile.ingestAging(tenantId, { ...snapshot, accountId: erpFirst, externalOpenArBalance: '90' });
          const create = () => orders.createOrder(ctx, {
            accountId: erpFirst, name: 'ERP first', ownerId: 'sales', currency: 'EGP', status: 'DRAFT',
            lineItems: [{ description: 'Credit test', quantity: 1, unitPrice: 20 }], customFields: {}, total: 20, subtotal: 20, taxAmount: 0, discountAmount: 0,
          });
          await expect(create()).rejects.toMatchObject({ code: 'CREDIT_HOLD' });
          const [blocked] = await profile.listHolds(tenantId, { accountId: erpFirst, limit: 1, page: 1 });
          expect(blocked?.exposureSnapshot).toMatchObject({ projectedExposure: '110', creditLimit: '100' });
          await resolveCreditHold(prisma, tenantId, blocked!.id, 'manager', { action: 'RELEASED', reason: 'Raise limit' });
          await profile.save(tenantId, erpFirst, 'manager', { currency: 'EGP', creditLimit: '125', maxOverdueDays: null });
          await expect(create()).resolves.toMatchObject({ accountId: erpFirst });
        } finally { vi.unstubAllEnvs(); }
      });
      const otherTenant = randomUUID();
      await runInTenantScope({ tenantId: otherTenant }, async () => {
        expect(await profile.get(otherTenant, accountId)).toBeNull();
        expect(await profile.listHolds(otherTenant, { limit: 10, page: 1 })).toEqual([]);
      });
    } finally {
      try {
        await runInTenantScope({ tenantId }, async () => {
          await prisma.$transaction(async tx => {
            await tx.salesOrder.deleteMany({ where: { tenantId } });
            await tx.documentSequence.deleteMany({ where: { tenantId } });
            await tx.creditHoldRecord.deleteMany({ where: { tenantId } });
            await tx.accountCreditProfile.deleteMany({ where: { tenantId } });
            await tx.outboxMessage.deleteMany({ where: { tenantId } });
          });
        });
      } finally { await raw.$disconnect(); }
    }
  }, 30000);
});
