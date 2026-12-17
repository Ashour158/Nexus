import Fastify from 'fastify';
import { globalErrorHandler } from '@nexus/service-utils';
import { describe, expect, it, vi } from 'vitest';
import { registerScheduleRoutes } from './schedules.routes.js';

async function fixture(permissions: string[]) {
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => {
    req.user = { tenantId: 'workspace', sub: 'rep', permissions } as never;
  });
  const db = {
    $transaction: vi.fn(), paymentSchedule: { findFirst: vi.fn().mockResolvedValue(null) },
    salesOrder: { findFirst: vi.fn() },
  };
  await registerScheduleRoutes(app, db as never);
  return { app, db };
}

describe('schedule authorization and validation', () => {
  it('scopes reads to the caller and denies every operation that requires write access', async () => {
    const { app, db } = await fixture(['quotes:read', 'contracts:read', 'invoices:read']);
    try {
      const url = '/api/v1/quotes/q/payment-schedule';
      const read = await app.inject({ method: 'GET', url });
      expect(read.json()).toEqual({ success: true, data: null });
      expect(db.paymentSchedule.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { tenantId: 'workspace', quoteId: 'q' },
      }));
      for (const path of ['quotes/q/payment-schedule', 'orders/o/payment-schedule',
        'orders/o/payment-schedule/run', 'contracts/c/renewal-terms', 'contracts/c/co-term', 'contracts/c/renewal-quote']) {
        const response = await app.inject({
          method: path.endsWith('terms') ? 'PATCH' : 'POST', url: '/api/v1/' + path, payload: {},
        });
        expect(response.statusCode, path).toBe(403);
      }
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.salesOrder.findFirst).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('requires both quote creation and contract editing for manual generation', async () => {
    for (const permission of ['contracts:update', 'quotes:create']) {
      const { app, db } = await fixture([permission]);
      try {
        const res = await app.inject({ method: 'POST', url: '/api/v1/contracts/c/renewal-quote', payload: {} });
        expect(res.statusCode).toBe(403);
        expect(db.$transaction).not.toHaveBeenCalled();
      } finally { await app.close(); }
    }
  });

  it('rejects supplied tenant fields and malformed amounts before opening a transaction', async () => {
    const { app, db } = await fixture(['quotes:update']);
    try {
      const row = { label: 'Deposit', percentage: '100', trigger: 'ON_ACCEPTANCE' };
      for (const payload of [{ tenantId: 'another', milestones: [row] },
        { milestones: [{ ...row, percentage: '1e2' }] }, { milestones: [] }]) {
        const res = await app.inject({ method: 'POST', url: '/api/v1/quotes/q/payment-schedule', payload });
        expect([400, 422]).toContain(res.statusCode);
      }
      expect(db.$transaction).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
