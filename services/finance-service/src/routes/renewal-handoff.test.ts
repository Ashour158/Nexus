import Fastify from 'fastify';
import { expect, it, vi, afterEach } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { registerContractsRoutes } from './contracts.routes.js';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('requires an authorized, current handoff to an eligible owner in this workspace', async () => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture-only');
  const id = 'cklf4cy8q0000z2r574n6wzck', ownerId = 'cklf4cy8q0000z2r574n6wzcl';
  const app = Fastify();
  const update = vi.fn().mockResolvedValue({ id, ownerId, version: 5 });
  const lookup = vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: [] }))
    .mockResolvedValueOnce(Response.json({ success: true, data: [{ id: ownerId, eligible: true }] }));
  vi.stubGlobal('fetch', lookup);
  const permissions = ['contracts:read'];
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => { req.user = { tenantId: 't', sub: 'desk', permissions } as never; });
  await registerContractsRoutes(app, { contract: { findFirst: async () => ({
    id, ownerId: 'old', tenantId: 't', currency: 'USD', version: 4, status: 'ACTIVE',
  }), update } } as never);
  const transfer = (expectedVersion: number) => app.inject({
    url: '/api/v1/contracts/' + id, method: 'PATCH', payload: { ownerId, expectedVersion },
  });
  try {
    expect((await transfer(4)).statusCode).toBe(403);
    permissions.push('contracts:update');
    expect((await transfer(3)).statusCode).toBe(409);
    expect(lookup).not.toHaveBeenCalled();
    expect((await transfer(4)).statusCode).toBe(422);
    expect(update).not.toHaveBeenCalled();
    expect((await transfer(4)).statusCode).toBe(200);
    expect(update).toHaveBeenCalledWith({ where: { tenantId: 't', id, version: 4, deletedAt: null },
      data: { ownerId, version: { increment: 1 } } });
  } finally { await app.close(); }
});
