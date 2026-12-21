import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@nexus/service-utils';
import { registerCompanyRoutes } from './company.routes.js';

it('creates then updates a profile and audit records in the signed-in workspace', async () => {
  const app = Fastify();
  const upsert = vi.fn().mockResolvedValue({ id: 'profile' });
  const create = vi.fn();
  const tx = {
    company: { findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ id: 'profile' }), upsert },
    auditLog: { create },
  };
  const transaction = vi.fn(async (fn: (db: typeof tx) => Promise<unknown>) => fn(tx));
  app.addHook('onRequest', async req => {
    Object.assign(req, { user: { sub: 'owner', tenantId: 'alpha', permissions: [PERMISSIONS.SETTINGS.UPDATE] } });
  });
  await registerCompanyRoutes(app, { $transaction: transaction } as never);
  try {
    for (const name of ['Sample', 'Updated']) {
      const response = await app.inject({ method: 'PUT', url: '/api/v1/company', payload: { name } });
      expect(response.statusCode).toBe(200);
      expect(upsert).toHaveBeenLastCalledWith({
        where: { tenantId: 'alpha' }, create: { tenantId: 'alpha', name }, update: { name },
      });
      expect(create).toHaveBeenLastCalledWith({ data: expect.objectContaining({
        tenantId: 'alpha', userId: 'owner', resourceId: 'profile', action: name === 'Sample' ? 'CREATE' : 'UPDATE',
      }) });
    }
    const denied = await app.inject({ method: 'PUT', url: '/api/v1/company', payload: { name: 'Other', tenantId: 'foreign' } });
    expect(denied.statusCode).toBe(400);
    expect(transaction).toHaveBeenCalledTimes(2);
  } finally {
    await app.close();
  }
});
