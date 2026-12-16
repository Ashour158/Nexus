import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ROLE_PERMISSIONS, globalErrorHandler } from '@nexus/service-utils';
import { registerCreditRoutes } from './credit.routes.js';

describe('credit route authorization', () => {
  it('enforces finance permissions and disallows manual override or tenant injection through profile edits', async () => {
    const server = Fastify();
    const transactions = vi.fn();
    const read = vi.fn().mockResolvedValue([]);
    const profile = vi.fn().mockResolvedValue(null);
    const tx = {
      $executeRaw: vi.fn(), outboxMessage: { create: vi.fn() },
      creditHoldRecord: { findFirst: vi.fn().mockResolvedValue(null), findMany: read },
      accountCreditProfile: { findFirst: profile, upsert: vi.fn().mockResolvedValue({ accountId: 'a1' }) },
    };
    transactions.mockImplementation(async fn => fn(tx));
    let permissions = ['invoices:read'];
    server.setErrorHandler(globalErrorHandler);
    server.addHook('preHandler', async request => {
      Object.assign(request, { user: { sub: 'reader', tenantId: 'tenant_1', permissions } });
    });
    try {
      await registerCreditRoutes(server, { ...tx, $transaction: transactions } as never);
      const root = '/api/v1/invoices/credit';
      expect((await server.inject({ method: 'GET', url: root + '/holds?status=OPEN' })).statusCode).toBe(200);
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'OPEN', tenantId: 'tenant_1' } }));
      const payload = { currency: 'EGP', creditLimit: '1000.50', maxOverdueDays: 5 };
      const put = (data: object) => server.inject({ method: 'PUT', url: root + '/profiles/a1', payload: data });
      for (permissions of [['invoices:update'], ['billing:credit'], ['billing:credit:own', 'invoices:update']]) {
        expect((await put(payload)).statusCode).toBe(403);
        expect((await server.inject({ method: 'POST', url: root + '/holds/h1/resolve',
          payload: { action: 'RELEASED', reason: 'blocked' } })).statusCode).toBe(403);
      }
      expect(transactions).not.toHaveBeenCalled();
      permissions = ROLE_PERMISSIONS.FINANCE!;
      expect((await put({ ...payload, tenantId: 'different' })).statusCode).toBe(422);
      expect((await put({ ...payload, overrideUntil: '2030-01-01' })).statusCode).toBe(422);
      expect(transactions).not.toHaveBeenCalled();
      expect((await put(payload)).statusCode).toBe(200);
      expect(transactions).toHaveBeenCalledTimes(1);
      expect(tx.accountCreditProfile.upsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({ ...payload, accountId: 'a1', tenantId: 'tenant_1', overrideUntil: null }),
      }));
    } finally { await server.close(); }
  });
});
