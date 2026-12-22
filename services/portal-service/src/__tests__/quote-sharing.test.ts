import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerPortalRoutes } from '../routes/portal.routes.js';

it('limits senders to their own quotes even when they supply another user ID', async () => {
  const app = Fastify();
  const createToken = vi.fn(async () => ({ token: 'issued' }));
  const permissions: string[] = [];
  app.addHook('preHandler', async req => {
    Object.assign(req, { user: { sub: 'rep', tenantId: 'team', permissions } });
  });
  await registerPortalRoutes(app, { createToken } as never);
  const issue = () => app.inject({
    method: 'POST', url: '/api/v1/portal/tokens',
    payload: { entityType: 'QUOTE', entityId: 'q', createdBy: 'someone', ownOnly: false },
  });
  expect((await issue()).statusCode).toBe(403);
  permissions.push('quotes:send');
  expect((await issue()).statusCode).toBe(201);
  expect(createToken).toHaveBeenCalledExactlyOnceWith('team', 'QUOTE', 'q', 'rep', 30, true);
  await app.close();
});
