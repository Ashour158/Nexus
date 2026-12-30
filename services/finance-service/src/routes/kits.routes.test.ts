import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerKitsRoutes } from './kits.routes.js';

it('uses active local offers for required components only and keeps cost data private', async () => {
  const app = Fastify();
  app.addHook('preHandler', async request => {
    Object.assign(request, { user: { sub: 'staff', tenantId: 'tenant', permissions: ['*'], roles: ['ADMIN'] } });
  });
  const items = [{ productId: 'a', quantity: 2 }, { productId: 'b', isOptional: true }];
  const products = [
    { id: 'a', currency: 'USD', listPrice: 10, isActive: true, customFields: { currencyPrices: [
      { currency: 'EGP', listPrice: 415, cost: 100, floor: 350 },
      { currency: 'EUR', listPrice: 11, cost: 5, floor: 6, salesEnd: '2000-01-01' },
    ] } },
    { id: 'b', currency: 'EGP', listPrice: 30, isActive: true },
  ];
  const tx = {
    product: { findMany: vi.fn().mockResolvedValue(products) },
    productKit: {
      findMany: vi.fn().mockResolvedValue([{ items }]),
      create: vi.fn(async ({ data }) => ({ id: 'kit', ...data })),
    },
    outboxMessage: { create: vi.fn().mockResolvedValue({}) },
  };
  await registerKitsRoutes(app, { ...tx, $transaction: (fn: (db: typeof tx) => unknown) => fn(tx) } as never);
  const url = '/api/v1/product-kits';
  try {
    const payload = { name: 'Bundle', currency: 'EGP', listPrice: 1, items };
    const response = await app.inject({ method: 'POST', url, payload });
    expect(response.json().data?.listPrice, response.body).toBe('830');
    expect(tx.product.findMany).toHaveBeenCalledWith({ where: { tenantId: 'tenant', isActive: true, id: { in: ['a', 'b'] } } });
    const responseList = await app.inject({ method: 'GET', url });
    expect(responseList.json().data[0].items[0].product.customFields.currencyPrices).toEqual([{ currency: 'EGP', listPrice: 415 }]);
    for (const bad of [{ currency: 'EUR', items: [items[0]] }, { items: [items[1]] }, { items: [items[0], items[0]] }]) {
      const result = await app.inject({ method: 'POST', url, payload: { ...payload, ...bad } });
      expect(result.statusCode).toBe(422);
    }
    expect(tx.outboxMessage.create).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});
