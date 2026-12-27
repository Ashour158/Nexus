import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerTicketRoutes } from './tickets.routes.js';

it('exposes only a renewal warning after caller-scoped contract and account checks', async () => {
  const app = Fastify();
  const renewalRisk = vi.fn().mockResolvedValue('ESCALATE');
  let permissions = ['contracts:read'];
  app.addHook('onRequest', async request => {
    Object.assign(request, { user: { tenantId: 'workspace', sub: 'finance', permissions } });
  });
  await registerTicketRoutes(app, { renewalRisk } as never);
  const read = () => app.inject({ url: '/api/v1/tickets/renewal-risk?contractId=term&accountId=customer',
    headers: { authorization: 'Bearer reviewer', 'x-tenant-id': 'foreign' } });
  const contract = { id: 'term', tenantId: 'workspace', accountId: 'customer', status: 'ACTIVE' };
  const account = { id: 'customer', tenantId: 'workspace' };
  const ok = (data: unknown) => Response.json({ success: true, data });
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  try {
    expect((await read()).statusCode).toBe(403);
    permissions = ['accounts:read', 'tickets:read'];
    expect((await read()).statusCode).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
    permissions = ['accounts:read', 'contracts:read'];
    for (const invalid of [{ tenantId: 'foreign' }, { accountId: 'other' }, { status: 'TERMINATED' }]) {
      fetcher.mockResolvedValueOnce(ok({ ...contract, ...invalid }));
      expect((await read()).statusCode).toBe(403);
    }
    fetcher.mockResolvedValueOnce(ok(contract)).mockResolvedValueOnce(ok({ ...account, tenantId: 'foreign' }));
    expect((await read()).statusCode).toBe(403);
    fetcher.mockResolvedValueOnce(ok(contract)).mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await read()).statusCode).toBe(403);
    fetcher.mockRejectedValueOnce(new Error('offline'));
    expect((await read()).statusCode).toBe(503);
    expect(renewalRisk).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(ok(contract)).mockResolvedValueOnce(ok(account));
    const response = await read();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.json()).toEqual({ success: true, data: { risk: 'ESCALATE' } });
    expect(renewalRisk).toHaveBeenCalledWith('workspace', 'customer');
    expect(fetcher).toHaveBeenLastCalledWith(expect.stringContaining('/api/v1/accounts/customer'), expect.objectContaining({
      headers: { authorization: 'Bearer reviewer', 'x-tenant-id': 'workspace' }, redirect: 'error',
    }));
    expect((await app.inject({ url: '/api/v1/tickets' })).statusCode).toBe(403);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});
