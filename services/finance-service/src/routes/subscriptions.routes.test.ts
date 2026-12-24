import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerSubscriptionsRoutes } from './subscriptions.routes.js';

it('keeps totals for active subscriptions in their own currency across result pages', async () => {
  const app = Fastify();
  const groupBy = vi.fn().mockResolvedValue([
    { currency: 'KWD', _count: { _all: 2 }, _sum: { mrr: '4.125', arr: '49.5' } },
    { currency: 'USD', _count: { _all: 1 }, _sum: { mrr: '5', arr: '60' } },
  ]);
  const findMany = vi.fn().mockResolvedValue([{ id: 'visible' }]);
  app.addHook('onRequest', async request => {
    request.user = { tenantId: 'one', sub: 'viewer', permissions: ['invoices:read'] } as never;
  });
  await registerSubscriptionsRoutes(app, { subscription: { findMany, count: async () => 26, groupBy } } as never);
  try {
    const res = await app.inject('/api/v1/subscriptions?page=2&limit=25');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      page: 2, items: [{ id: 'visible' }],
      summary: { activeCount: 3, mrr: null, arr: null, byCurrency: [
        { currency: 'KWD', mrr: '4.125' }, { currency: 'USD', mrr: '5' },
      ] },
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 25, take: 25 }));
    expect(groupBy).toHaveBeenCalledWith(expect.objectContaining({
      by: ['currency'], where: expect.objectContaining({ tenantId: 'one' }),
    }));
  } finally { await app.close(); }
});
