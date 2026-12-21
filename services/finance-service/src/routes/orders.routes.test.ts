import Fastify from 'fastify';
import { globalErrorHandler, ROLE_PERMISSIONS } from '@nexus/service-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerOrdersRoutes } from './orders.routes.js';
import { registerScheduleRoutes } from './schedules.routes.js';

const rows = [
  { id: 'mine', ownerId: 'seller', tenantId: 't', status: 'CANCELLED' },
  { id: 'theirs', ownerId: 'another', tenantId: 't', status: 'CANCELLED' },
  { id: 'outside', ownerId: 'seller', tenantId: 'other', status: 'CANCELLED' },
];

async function fixture(permissions: string[]) {
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => {
    req.user = { tenantId: 't', sub: 'seller', permissions } as never;
  });
  const filter = ({ where }: { where: { tenantId: string; id?: string; ownerId?: { in: string[] } } }) =>
    rows.filter(row => row.tenantId === where.tenantId && (!where.id || row.id === where.id) &&
      (!where.ownerId || where.ownerId.in.includes(row.ownerId)));
  const db = {
    salesOrder: {
      findFirst: vi.fn(args => filter(args)[0] ?? null),
      findMany: vi.fn(filter), count: vi.fn(args => filter(args).length),
    },
    orderFulfillment: { findFirst: vi.fn().mockResolvedValue(null) },
    quote: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  await registerOrdersRoutes(app, db as never, {} as never);
  await registerScheduleRoutes(app, db as never);
  return { app, db };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('order authorization', () => {
  it('filters both counts and rows and denies related reads and writes before side effects', async () => {
    const { app, db } = await fixture(ROLE_PERMISSIONS.SALES_REP);
    try {
      const list = await app.inject({ url: '/api/v1/orders?ownerId=another' });
      expect(list.json().data).toMatchObject({ total: 1, data: [rows[0]] });
      expect((await app.inject({ url: '/api/v1/orders/mine' })).statusCode).toBe(200);
      for (const path of ['orders/outside', 'orders/theirs', 'orders/theirs/payment-schedule', 'orders/theirs/fulfillments']) {
        expect((await app.inject({ url: '/api/v1/' + path })).statusCode, path).toBe(404);
      }
      expect((await app.inject({ method: 'PATCH', url: '/api/v1/orders/theirs', payload: { name: 'x' } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'PATCH', url: '/api/v1/fulfillments/f', payload: { carrier: 'x' } })).statusCode).toBe(404);
      expect(db.orderFulfillment.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'f', tenantId: 't', order: { tenantId: 't', ownerId: { in: ['seller'] } } },
      }));
      expect((await app.inject({ method: 'POST', url: '/api/v1/quotes/q/convert-order' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: '/api/v1/orders',
        payload: { accountId: 'a', ownerId: 'another', name: 'x' } })).statusCode).toBe(403);
      for (const remainderOnly of [false, true]) {
        expect((await app.inject({ method: 'POST', url: '/api/v1/orders/mine/cancel',
          payload: { reason: 'requested', remainderOnly } })).statusCode).toBe(403);
      }
    } finally { await app.close(); }
  });

  it.each(['FINANCE', 'ADMIN'])('preserves desk access and idempotent cancel for %s', async role => {
    const { app } = await fixture(ROLE_PERMISSIONS[role]);
    try {
      expect((await app.inject({ method: 'POST', url: '/api/v1/orders/theirs/cancel',
        payload: { reason: 'requested' } })).statusCode).toBe(200);
      expect((await app.inject({ url: '/api/v1/orders/outside' })).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it('limits managers to verified tenant reports and falls back to self when unavailable', async () => {
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fake');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: [
      { userId: 'another', tenantId: 't' }, { userId: 'elsewhere', tenantId: 'other' },
    ] })));
    const { app, db } = await fixture(ROLE_PERMISSIONS.SALES_MANAGER);
    try {
      expect((await app.inject({ url: '/api/v1/orders' })).json().data.total).toBe(2);
      expect(db.salesOrder.count).toHaveBeenCalledWith({ where: expect.objectContaining({
        ownerId: { in: ['seller', 'another'] },
      }) });
      vi.stubEnv('INTERNAL_SERVICE_TOKEN', '');
      expect((await app.inject({ url: '/api/v1/orders' })).json().data).toMatchObject({ total: 1, hierarchyUnavailable: true });
      expect((await app.inject({ url: '/api/v1/orders/theirs' })).statusCode).toBe(404);
    } finally { await app.close(); }
  });
});
