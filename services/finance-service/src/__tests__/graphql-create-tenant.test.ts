import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '@nexus/service-utils';
import { resolvers } from '../graphql/resolvers.js';

describe.each([
  ['createProduct', 'product'],
  ['createPriceTier', 'priceTier'],
  ['createPromoCode', 'promoCode'],
  ['createContract', 'contract'],
  ['createSubscription', 'subscription'],
  ['createCurrency', 'currency'],
  ['createTaxZone', 'taxZone'],
  ['createTaxRate', 'taxRate'],
] as const)('%s tenant boundary', (method, model) => {
  const mutate = resolvers.Mutation[method];
  const input = { tenantId: 'tenant-a', rate: 0.15, currency: 'USD', ...(model === 'taxZone' && { country: 'SA' }) };
  it('refuses mismatched or missing verified identities before any insert', async () => {
    const create = vi.fn();
    const prisma = { [model]: { create } };
    for (const principal of [
      { tenantId: 'tenant-b', userId: 'user' },
      { tenantId: null, userId: 'user' },
      { tenantId: 'tenant-a', userId: null },
    ]) {
      await expect(mutate(null, { input }, { prisma, ...principal })).rejects.toThrow(ForbiddenError);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('writes the verified tenant on a matching request', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'new' });
    const prisma = { [model]: { create } };
    await mutate(null, { input }, { prisma, tenantId: 'tenant-a', userId: 'user' });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId: 'tenant-a' }) });
  });
});

it('refuses a country-less tax zone even with matching tenant identity', async () => {
  const create = vi.fn();
  await expect(resolvers.Mutation.createTaxZone(null, { input: { tenantId: 'tenant-a', name: 'VAT' } }, {
    prisma: { taxZone: { create } }, tenantId: 'tenant-a', userId: 'user',
  })).rejects.toThrow('VAT country is required');
  expect(create).not.toHaveBeenCalled();
});
