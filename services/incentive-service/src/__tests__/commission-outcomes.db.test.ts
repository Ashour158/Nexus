import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/incentive-client/index.js';
import { createCommissionService, payrollReview } from '../services/commission.service.js';

const url = process.env.NEXUS_TEST_INCENTIVE_APP_DATABASE_URL;
it.skipIf(!url)('serializes split changes, reversals and paid re-wins across two tenants', async () => {
  const client = new PrismaClient({ datasources: { db: { url: url! } } });
  const db = createTenantScopedClient(client);
  const service = createCommissionService(db);
  const left = randomUUID(), right = randomUUID();
  const dealId = randomUUID();
  const first = {
    dealId, ownerId: 'a', amount: '10000', currency: 'USD', dealVersion: 2, occurredAt: '2026-11-01T00:00:00Z',
  };
  try {
    for (const tenantId of [left, right]) {
      await runInTenantScope({ tenantId }, async () => {
        await service.createPlan(tenantId, { name: 'Revenue', rules: [{ ratePercent: 10 }] });
      });
    }
    await runInTenantScope({ tenantId: left }, async () => {
      await service.reopenDeal(left, dealId, 3);
      await service.computeForWonDeal(left, first);
      await service.computeForWonDeal(left, { ...first, dealVersion: undefined });
      expect(await service.listStatements(left)).toEqual([]);
    });
    await runInTenantScope({ tenantId: right }, async () => {
      expect(await db.commissionOutcome.findFirst({ where: { dealId } })).toBeNull();
      await service.computeForWonDeal(right, first);
      expect(await service.listStatements(right)).toHaveLength(1);
    });
    await runInTenantScope({ tenantId: left }, async () => {
      const won = { ...first, dealVersion: 4, teamSplits: [
        { userId: 'a', splitPercent: 60 }, { userId: 'b', splitPercent: 40 },
      ] };
      const attempts = await Promise.all([1, 2, 3].map(() => service.computeForWonDeal(left, won)));
      expect(attempts.filter(Boolean)).toHaveLength(1);
      const [a] = await service.listStatements(left, { ownerId: 'a' });
      const [b] = await service.listStatements(left, { ownerId: 'b' });
      await service.approveStatement(left, a!.id, 'manager');
      const paid = await service.payStatement(left, a!.id, 'payroll', { reference: 'batch-1', amount: '600', currency: 'USD' });
      if (!paid) throw new Error('Missing paid statement');
      await service.approveStatement(left, b!.id, 'manager');
      const rewon = { ...first, dealVersion: 6, occurredAt: '2026-12-01T00:00:00Z', teamSplits: [
        { userId: 'a', splitPercent: 50 }, { userId: 'c', splitPercent: 50 },
      ] };
      for (let replay = 0; replay < 2; replay++) {
        await service.computeForWonDeal(left, rewon);
        await service.reopenDeal(left, dealId, 5);
        await service.computeForWonDeal(left, { ...first, ownerId: 'stale' });
      }
      const rows = await service.listStatements(left);
      expect(rows).toHaveLength(3);
      const original = rows.find(row => row.ownerId === 'a')!;
      expect(original).toMatchObject({
        status: 'PAID', paidAt: paid.paidAt, periodMonth: '2026-11', holdReason: expect.stringMatching(/Payroll review/),
        evidence: { dealVersion: 6, proposedAward: { periodMonth: '2026-12', splitPercent: '50.000' } },
      });
      expect(original.commissionAmount.toFixed(2)).toBe('600.00');
      expect(original.adjustmentDue.toFixed(2)).toBe('-100.00');
      const report = payrollReview(rows);
      expect(report.totals).toEqual([{ currency: 'USD', paid: '600.00', adjustmentDue: '-100.00', approved: '0.00' }]);
      expect(report.statements.find(row => row.ownerId === 'a')).toMatchObject({
        statementId: original.id, proposedCurrency: 'USD', proposedAmount: '500.00', proposedPeriod: '2026-12',
      });
      expect(original.splitPercent?.toString()).toBe('60');
      const retired = rows.find(row => row.ownerId === 'b')!;
      expect(retired).toMatchObject({ status: 'PENDING', approvedAt: null, approvedBy: null });
      expect(retired.commissionAmount.toString()).toBe('0');
      await expect(service.approveStatement(left, retired.id, 'manager')).rejects.toThrow(/reopened/);
      const fresh = rows.find(row => row.ownerId === 'c')!;
      expect(fresh.periodMonth).toBe('2026-12');
      expect(fresh.commissionAmount.toFixed(2)).toBe('500.00');
      await service.reopenDeal(left, dealId, 7);
      await service.createPlan(left, { name: 'New plan', rules: [{ ratePercent: 12 }] });
      await service.computeForWonDeal(left, { ...first, dealVersion: 8, currency: 'EUR' });
      const [fx] = await service.listStatements(left, { ownerId: 'a' });
      expect(fx).toMatchObject({
        status: 'PAID', currency: 'USD', planId: paid.planId,
        evidence: { dealVersion: 8, proposedAward: { commissionAmount: '1200.00', currency: 'EUR' } },
      });
      expect(fx!.adjustmentDue.toFixed(2)).toBe('-600.00');
      const afterTransfer = payrollReview([fx!]);
      expect(afterTransfer.statements[0]).toMatchObject({
        status: 'PAID', currency: 'USD', adjustmentDue: '-600.00', proposedCurrency: 'EUR', proposedAmount: '1200.00',
      });
      expect(afterTransfer.totals).toEqual([{ currency: 'USD', paid: '600.00', approved: '0.00', adjustmentDue: '-600.00' }]);
      expect((await service.refreshStatement(left, fx!.id))?.holdReason).toMatch(/Payroll review/);
      expect(await service.computeForWonDeal(left, { ...first, dealVersion: 8 })).toBeNull();
    });
    await runInTenantScope({ tenantId: right }, async () => {
      const rows = await service.listStatements(right);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.commissionAmount.toFixed(2)).toBe('1000.00');
    });
  } finally {
    for (const tenantId of [left, right]) {
      await runInTenantScope({ tenantId }, async () => {
        await db.commissionStatement.deleteMany({ where: { tenantId } });
        await db.commissionOutcome.deleteMany({ where: { tenantId } });
        await db.commissionPlan.deleteMany({ where: { tenantId } });
      });
    }
    await client.$disconnect();
  }
}, 30_000);
