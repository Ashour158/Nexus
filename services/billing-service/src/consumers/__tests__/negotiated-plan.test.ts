import { expect, it, vi } from 'vitest';
import { ensurePlan } from '../finance-subscription.consumer.js';

it('isolates negotiated totals, preserves terms and refuses inactive or Stripe-linked conflicts', async () => {
  const standard = {
    name: 'Annual', productId: 'product', currency: 'USD', interval: 'ANNUAL', amount: 7500,
    taxRate: '5', trialDays: 2, features: ['a'], isActive: true, stripePriceId: null,
  };
  const requested = { ...standard, amount: 4750 };
  const findFirst = vi.fn().mockResolvedValueOnce(standard).mockResolvedValueOnce(null);
  const create = vi.fn().mockResolvedValue({ id: 'negotiated', stripePriceId: null });
  const db = { plan: { findFirst, create } } as never;
  expect(await ensurePlan(db, 'tenant', requested)).toMatchObject({ id: 'negotiated' });
  expect(create.mock.calls[0]![0].data).toMatchObject({
    tenantId: 'tenant', amount: 4750, currency: 'USD', taxRate: '5', trialDays: 2, features: ['a'],
  });
  expect(create.mock.calls[0]![0].data.name).not.toBe('Annual');
  for (const change of [{ isActive: false }, { stripePriceId: 'bound' }, { currency: 'EUR' }]) {
    findFirst.mockResolvedValueOnce({ ...standard, ...change });
    await expect(ensurePlan(db, 'tenant', requested)).rejects.toThrow(/Reconcile/);
  }
  expect(create).toHaveBeenCalledTimes(1);
});
