import { beforeEach, expect, it, vi } from 'vitest';
import { Decimal } from 'decimal.js';
import { createCommissionService, payrollReview } from '../services/commission.service.js';

const finance = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', () => ({ callInternalService: finance }));

const win = { ownerId: 'rep', dealId: 'deal', amount: '10000', currency: 'EGP' };
const receipt = (paid: string, margin: string | null = null) => ({ data: {
  dealId: win.dealId, settled: { EGP: paid }, quote: { id: 'q', currency: 'EGP', marginTotal: margin },
} });
function fixture(basis: 'MARGIN' | 'REVENUE' | 'CASH') {
  let row: any;
  const save = ({ data }: any) => {
    row = { id: 's', adjustmentDue: '0', ...row, ...data, baseAmount: new Decimal(data.baseAmount ?? row?.baseAmount) };
    return row;
  };
  const rule = { id: 'r', ratePercent: '10', priority: 1 };
  let outcome: unknown;
  const db = {
    $transaction: (execute: (tx: unknown) => Promise<unknown>) => execute(db),
    $executeRaw: vi.fn(),
    commissionOutcome: {
      findUnique: async () => outcome,
      upsert: async ({ create }: any) => { outcome = create; },
    },
    commissionPlan: { findMany: async () => [{ id: 'plan', basis, rules: [rule], settlementPercent: 80 }] },
    commissionStatement: {
      findFirst: async () => row, findUnique: async () => row, findMany: async () => row ? [row] : [],
      create: save, update: save,
    },
  };
  const service = createCommissionService(db as never);
  return { service, row: () => row };
}

beforeEach(() => { finance.mockReset().mockResolvedValue(receipt('0')); });

it.each(['NaN', 'Infinity'])('holds unverified cash when cleared funds are %s', async value => {
  const { service, row } = fixture('CASH');
  finance.mockResolvedValue(receipt(value));
  await service.computeForWonDeal('tenant', win);
  expect(row().commissionAmount).toBe('0.00');
  await expect(service.approveStatement('tenant', 's', 'mgr')).rejects.toThrow(/threshold/);
});

it('rechecks verified margin even when changed evidence rounds to the same award', async () => {
  const { service, row } = fixture('MARGIN');
  finance.mockResolvedValue(receipt('0', '100.000'));
  await service.computeForWonDeal('tenant', win);
  await service.approveStatement('tenant', 's', 'mgr');
  finance.mockResolvedValue(receipt('0', '100.001'));
  await expect(service.payStatement('tenant', 's', 'finance',
    { amount: '10.00', reference: 'pay1', currency: 'EGP' })).rejects.toThrow(/approve/);
  expect(row()).toMatchObject({ status: 'PENDING', approvedBy: null, evidence: { marginTotal: '100.001' } });
});

it('excludes self-approved legacy amounts until an independent reviewer signs', async () => {
  const { service, row } = fixture('REVENUE');
  await service.computeForWonDeal('tenant', win);
  Object.assign(row(), { status: 'APPROVED', approvedBy: 'rep', updatedAt: new Date() });
  expect(payrollReview([row()]).totals[0].approved).toBe('0.00');
  await service.approveStatement('tenant', 's', 'mgr');
  expect(payrollReview([row()]).totals[0].approved).toBe('1000.00');
  expect(row().disputeHistory[0].note).toMatch(/rep/);
});

it('requires three identities, resolved disputes and matching payment evidence', async () => {
  const { service, row } = fixture('REVENUE');
  await service.computeForWonDeal('tenant', win);
  await expect(service.approveStatement('tenant', 's', 'rep')).rejects.toThrow(/beneficiary/);
  await service.approveStatement('tenant', 's', 'mgr');
  const pay = (actor: string, amount = '1000', currency = 'EGP', reference = 'PAY-9') =>
    service.payStatement('tenant', 's', actor, { amount, currency, reference });
  for (const actor of ['rep', 'mgr']) await expect(pay(actor)).rejects.toThrow(/different people/);
  await expect(pay('finance', '999')).rejects.toThrow(/exact/);
  await expect(pay('finance', '1000', 'USD')).rejects.toThrow(/currency/);
  await expect(pay('finance', '1000', 'EGP', ' ')).rejects.toThrow(/reference/);
  expect(await service.recordDispute('tenant', 's', 'peer', false, 'Credit')).toBeNull();
  await service.recordDispute('tenant', 's', 'rep', false, 'Check split');
  await expect(pay('finance')).rejects.toThrow(/dispute/);
  expect(await service.recordDispute('tenant', 's', 'rep', true, 'Own review')).toBeNull();
  await service.recordDispute('tenant', 's', 'mgr', true, 'Verified split');
  await pay('finance');
  expect(row().disputeHistory).toHaveLength(2);
  expect(row()).toMatchObject({ paidBy: 'finance', paidAt: expect.any(Date), paymentReference: 'PAY-9' });
});

it('holds an unverified margin, then earns ten percent of confirmed margin, never revenue', async () => {
  const { service, row } = fixture('MARGIN');
  await service.computeForWonDeal('tenant', win);
  expect(row().holdReason).toMatch(/margin/);
  expect(row().commissionAmount).toBe('0.00');
  await expect(service.approveStatement('tenant', 's', 'mgr')).rejects.toThrow(/margin/);
  finance.mockResolvedValue(receipt('0', '2000'));
  await service.computeForWonDeal('tenant', win);
  expect(row().commissionAmount).toBe('200.00');
  expect(row().holdReason).toBeNull();
});

it('waits for cleared cash, pays once, and exposes the adjustment after a bounce', async () => {
  const { service, row } = fixture('CASH');
  await service.computeForWonDeal('tenant', win);
  finance.mockResolvedValue(receipt('7999.99'));
  await service.reconcileInvoice('tenant', 'i');
  expect(row().commissionAmount).toBe('0.00');
  finance.mockResolvedValue(receipt('8000'));
  await service.reconcileInvoice('tenant', 'i');
  await service.approveStatement('tenant', 's', 'mgr');
  await service.payStatement('tenant', 's', 'payroll', { reference: 'batch-1', amount: '1000', currency: 'EGP' });
  await service.reconcileInvoice('tenant', 'i');
  expect(row().status).toBe('PAID');
  await expect(service.payStatement('tenant', 's', 'payroll', { reference: 'batch-1', amount: '1000', currency: 'EGP' })).rejects.toThrow();
  finance.mockResolvedValue(receipt('100'));
  await service.reconcileInvoice('tenant', 'i');
  await service.reconcileInvoice('tenant', 'i');
  expect(row().commissionAmount).toBe('1000.00');
  expect(row().adjustmentDue).toBe('-1000.00');
});

it('reverses a booked award when the deal is reopened', async () => {
  const { service, row } = fixture('REVENUE');
  await service.computeForWonDeal('tenant', win);
  expect(row().commissionAmount).toBe('1000.00');
  await service.reopenDeal('tenant', win.dealId);
  expect(row().commissionAmount).toBe('0.00');
  expect(row().holdReason).toMatch(/reopened/);
});

it.each([false, true])('re-awards only a later version and ignores delayed reversals (paid=%s)', async paid => {
  const { service, row } = fixture('REVENUE');
  await service.computeForWonDeal('tenant', { ...win, dealVersion: 3 });
  if (paid) {
    await service.approveStatement('tenant', 's', 'mgr');
    await service.payStatement('tenant', 's', 'payroll', { reference: 'batch-1', amount: '1000', currency: 'EGP' });
  }
  await service.reopenDeal('tenant', win.dealId, 4);
  await service.computeForWonDeal('tenant', { ...win, dealVersion: 3 });
  expect(row().holdReason).toMatch(/reopened/);
  if (paid) expect(row().adjustmentDue).toBe('-1000.00');
  await service.computeForWonDeal('tenant', { ...win, dealVersion: 5, amount: '12000' });
  await service.reopenDeal('tenant', win.dealId, 4);
  expect(row().holdReason).toBeNull();
  expect(row().status).toBe(paid ? 'PAID' : 'PENDING');
  expect(row().commissionAmount).toBe(paid ? '1000.00' : '1200.00');
  expect(row().adjustmentDue).toBe(paid ? '200.00' : '0.00');
});

it('uses the re-win cash threshold without changing the paid booking or its evidence', async () => {
  const { service, row } = fixture('CASH');
  finance.mockResolvedValue(receipt('8000'));
  await service.computeForWonDeal('tenant', { ...win, dealVersion: 1 });
  await service.approveStatement('tenant', 's', 'manager');
  await service.payStatement('tenant', 's', 'payroll', { reference: 'batch-1', amount: '1000', currency: 'EGP' });
  await service.computeForWonDeal('tenant', { ...win, dealVersion: 3, amount: '12000' });
  expect(row().adjustmentDue).toBe('-1000.00');
  finance.mockResolvedValue(receipt('9600'));
  await service.reconcileInvoice('tenant', 'i');
  await service.reconcileInvoice('tenant', 'i');
  expect(row()).toMatchObject({
    adjustmentDue: '200.00', bookedAmount: '10000.00', status: 'PAID',
    evidence: { paidEvidence: { settled: { EGP: '8000' } }, proposedAward: { bookedAmount: '12000.00' } },
  });
});

it('invalidates cash approval when the underlying receipt changes even above the threshold', async () => {
  const { service, row } = fixture('CASH');
  finance.mockResolvedValue(receipt('8000'));
  await service.computeForWonDeal('tenant', win);
  await service.approveStatement('tenant', 's', 'manager');
  finance.mockResolvedValue(receipt('8100'));
  await expect(service.payStatement('tenant', 's', 'payroll', { reference: 'batch-1', amount: '1000', currency: 'EGP' })).rejects.toThrow(/approve/);
  expect(row()).toMatchObject({ status: 'PENDING', approvedBy: null, approvedAt: null });
});

it('does not award stale cash from a delayed invoice lookup', async () => {
  const { service, row } = fixture('CASH');
  await service.computeForWonDeal('tenant', win);
  finance.mockResolvedValueOnce(receipt('10000')).mockResolvedValue(receipt('0'));
  await service.reconcileInvoice('tenant', 'invoice');
  expect(row().commissionAmount).toBe('0.00');
  expect(row().holdReason).toMatch(/threshold/);
});

it('does not accept an event-supplied margin during a finance outage', async () => {
  const { service, row } = fixture('MARGIN');
  finance.mockRejectedValue(new Error('unavailable'));
  await service.computeForWonDeal('tenant', { ...win, marginAmount: 5000 });
  expect(row().commissionAmount).toBe('0.00');
  expect(row().holdReason).toMatch(/margin/);
});

it('preserves fils from booked revenue through approval and independent payroll confirmation', async () => {
  const { service, row } = fixture('REVENUE');
  await service.computeForWonDeal('tenant', { ...win, currency: 'KWD', amount: '100.055' });
  expect(row().bookedAmount).toBe('100.055');
  await service.approveStatement('tenant', 's', 'mgr');
  expect(payrollReview([row()]).totals[0].approved).toBe('10.006');
  const confirm = (amount: string) => service.payStatement('tenant', 's', 'payroll', { amount, reference: 'P1', currency: 'KWD' });
  await expect(confirm('10.01')).rejects.toThrow(/exact/);
  await confirm('10.006');
  expect(payrollReview([row()]).totals[0].paid).toBe('10.006');
});
