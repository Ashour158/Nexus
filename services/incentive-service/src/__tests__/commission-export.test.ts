import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { PERMISSIONS, ROLE_PERMISSIONS } from '@nexus/service-utils';
import { registerCommissionRoutes } from '../routes/commission.routes.js';
import { createCommissionService } from '../services/commission.service.js';

it('separates seller disputes, reviewer decisions and payroll confirmations over HTTP', async () => {
  const app = Fastify();
  const id = 'clp0000000000000000000001';
  const listPlans = vi.fn(async () => [{ id }]);
  const getPlan = vi.fn(async () => ({ id }));
  const recordDispute = vi.fn(async () => ({ id }));
  const payStatement = vi.fn(async () => ({ id }));
  const listStatements = vi.fn(async () => []);
  let user = { tenantId: 't', sub: 'rep', permissions: ROLE_PERMISSIONS.SALES_REP! };
  app.addHook('preHandler', async request => { Object.assign(request, { user }); });
  await registerCommissionRoutes(app, { recordDispute, payStatement, listStatements, listPlans, getPlan } as never);
  const post = (action: string, payload: Record<string, string>) => app.inject({
    method: 'POST', url: '/api/v1/commission/statements/' + id + '/' + action, payload,
  });
  try {
    const plans = '/api/v1/commission/plans';
    expect((await app.inject(plans)).statusCode).toBe(403);
    expect((await app.inject(plans + '/' + id)).statusCode).toBe(403);
    expect(listPlans).not.toHaveBeenCalled();
    expect(getPlan).not.toHaveBeenCalled();
    expect((await app.inject('/api/v1/commission/statements?ownerId=other')).statusCode).toBe(200);
    expect(listStatements).toHaveBeenCalledWith('t', { ownerId: 'rep' });
    expect((await post('dispute', { note: 'Check split' })).statusCode).toBe(200);
    expect(recordDispute).toHaveBeenCalledWith('t', id, 'rep', false, 'Check split');
    expect((await post('resolve', { note: 'Ignore' })).statusCode).toBe(403);
    user = { ...user, sub: 'manager', permissions: [PERMISSIONS.COMMISSION.APPROVE] };
    const receipt = { amount: '123.45', currency: 'EGP', reference: 'payroll-5' };
    expect((await post('pay', receipt)).statusCode).toBe(403);
    user = { ...user, sub: 'finance', permissions: [PERMISSIONS.COMMISSION.PAY] };
    expect((await post('pay', {})).statusCode).toBe(400);
    expect((await post('pay', { ...receipt, paidBy: 'spoof' })).statusCode).toBe(200);
    expect(payStatement).toHaveBeenCalledExactlyOnceWith('t', id, 'finance', receipt);
    user = { ...user, sub: 'ops', permissions: [PERMISSIONS.COMMISSION.MANAGE] };
    expect((await app.inject(plans)).statusCode).toBe(200);
    expect((await app.inject(plans + '/' + id)).statusCode).toBe(200);
    expect(listPlans).toHaveBeenCalledExactlyOnceWith('t');
    expect(getPlan).toHaveBeenCalledExactlyOnceWith('t', id);
  } finally { await app.close(); }
});

it('returns a complete statement list above 500 and fails visibly above 5000', async () => {
  const app = Fastify();
  const findMany = vi.fn(async ({ take }: { take: number }) =>
    Array.from({ length: take }, (_, id) => ({ id })));
  const service = createCommissionService({ commissionStatement: { findMany } } as never);
  app.addHook('preHandler', async request => {
    Object.assign(request, { user: { tenantId: 't', sub: 'rep', permissions: [PERMISSIONS.COMMISSION.READ] } });
  });
  await registerCommissionRoutes(app, service);
  const read = () => app.inject({ method: 'GET', url: '/api/v1/commission/statements?ownerId=other&periodMonth=2026-12' });
  try {
    const overflow = await read();
    expect(overflow.statusCode).toBe(422);
    expect(overflow.json()).toEqual({ success: false, error: expect.stringMatching(/5000/) });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      take: 5001, where: expect.objectContaining({ tenantId: 't', ownerId: 'rep', periodMonth: '2026-12' }),
    }));
    findMany.mockResolvedValueOnce(Array.from({ length: 5000 }, (_, id) => ({ id })));
    expect((await read()).json().data).toHaveLength(5000);
  } finally {
    await app.close();
  }
});
