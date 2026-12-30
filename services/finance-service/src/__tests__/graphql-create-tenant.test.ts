import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '@nexus/service-utils';
import { resolvers } from '../graphql/resolvers.js';
vi.mock('@nexus/cache', () => ({
  NexusCache: class { async del() {} async invalidatePattern() {} },
}));
vi.mock('@nexus/service-utils', async load => ({
  ...await load<typeof import('@nexus/service-utils')>(),
  callInternalService: async () => ({ data: [{ id: 'staff-123' }] }),
}));
vi.mock('@nexus/kafka', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/kafka')>(),
  NexusProducer: class { async publish() {} },
}));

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
    const create = vi.fn().mockResolvedValue({ id: 'new', totalValue: '10' });
    const tx = {
      [model]: { create, findFirst: vi.fn().mockResolvedValue(null) }, $queryRaw: async () => [{ nextSequence: 2 }],
      cpqTransitionLedger: { create: vi.fn() }, outboxMessage: { create: vi.fn() },
    };
    const prisma = { ...tx, $transaction: (callback: (value: typeof tx) => unknown) => callback(tx) };
    const data = model === 'contract' ? { ...input, accountId: 'c' + 'a'.repeat(24),
      ownerId: 'staff-123', totalValue: 10, name: 'Test', contractNumber: 'ignored' }
      : model === 'product' ? { ...input, sku: 'SKU', name: 'Service', listPrice: 10 } : input;
    await mutate(null, { input: data }, { prisma, tenantId: 'tenant-a', userId: 'user',
      quoteViewer: { permissions: ['contracts:create', 'invoices:update', 'products:create', 'products:update'], roles: [] } });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId: 'tenant-a' }),
      ...(model === 'product' && { include: { priceTiers: true } }) });
    if (model === 'contract') {
      expect(tx.cpqTransitionLedger.create).toHaveBeenCalledWith({ data: expect.objectContaining({
        tenantId: 'tenant-a', entityId: 'new', actorId: 'user', action: 'contract.created',
      }) });
      expect(tx.outboxMessage.create).toHaveBeenCalledWith({ data: expect.objectContaining({
        tenantId: 'tenant-a', aggregateId: 'new', eventType: 'contract.created',
      }) });
    }
  });
});

it('refuses a country-less tax zone even with matching tenant identity', async () => {
  const create = vi.fn();
  await expect(resolvers.Mutation.createTaxZone(null, { input: { tenantId: 'tenant-a', name: 'VAT' } }, {
    prisma: { taxZone: { create } }, tenantId: 'tenant-a', userId: 'user',
  })).rejects.toThrow('VAT country is required');
  expect(create).not.toHaveBeenCalled();
});

it('protects private costs and floors and only permits authorized catalog deactivation', async () => {
  const row = { id: 'p', tenantId: 't', currency: 'USD', listPrice: 45, cost: 20, pricingRules: [{ type: 'FLOOR', floors: { DEFAULT: 40 } }],
    customFields: { currencyPrices: [{ currency: 'KWD', listPrice: 21, cost: 10, floor: 18 }] } };
  const product = { findFirst: vi.fn().mockResolvedValue(row), update: vi.fn() };
  const ctx = { tenantId: 't', userId: 'staff', prisma: { product }, quoteViewer: { permissions: ['products:read'], roles: [] } };
  for (const view of [await resolvers.Query.product(null, { id: 'p' }, ctx),
    await resolvers.Product.__resolveReference({ id: 'p' }, ctx)]) {
    expect(view).toMatchObject({ cost: null, pricingRules: [] });
    expect(view.customFields.currencyPrices).toEqual([{ currency: 'KWD', listPrice: 21 }]);
  }
  await expect(resolvers.Mutation.deleteProduct(null, { id: 'p' }, ctx)).rejects.toThrow(ForbiddenError);
  await expect(resolvers.Mutation.updateProduct(null, { id: 'p', input: { listPrice: 13 } }, ctx)).rejects.toThrow(ForbiddenError);
  await expect(resolvers.Mutation.createPriceTier(null, { input: { tenantId: 't' } }, ctx)).rejects.toThrow(ForbiddenError);
  ctx.quoteViewer.permissions.push('products:update', 'products:delete');
  await expect(resolvers.Mutation.updateProduct(null, { id: 'p', input: { listPrice: 13 } }, ctx)).rejects.toThrow(/minimum/);
  expect(product.update).not.toHaveBeenCalled();
  await resolvers.Mutation.deleteProduct(null, { id: 'p' }, ctx);
  expect(product.update).toHaveBeenCalledWith({ where: { id: 'p', tenantId: 't' }, data: { isActive: false } });
});


it('keeps signed fields and contract numbers server-controlled on GraphQL', async () => {
  const ctx = { tenantId: 't', userId: 'u', prisma: {}, quoteViewer: { roles: [], permissions: ['contracts:create'] } };
  const { createContract, updateContract, deleteContract } = resolvers.Mutation;
  await expect(createContract(null, { input: { tenantId: 't', status: 'ACTIVE' } }, ctx)).rejects.toThrow('drafts');
  await expect(createContract(null, { input: { tenantId: 't', signedById: 'user' } }, ctx)).rejects.toThrow('signing');
  await expect(deleteContract(null, { id: 'c' }, ctx)).rejects.toThrow(ForbiddenError);
  ctx.quoteViewer.permissions.push('contracts:update');
  await expect(updateContract(null, { id: 'c', input: { contractNumber: 'new' } }, ctx)).rejects.toThrow('reference');
});
