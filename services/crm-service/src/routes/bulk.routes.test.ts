import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerBulkRoutes } from './bulk.routes.js';

const handlers = vi.hoisted(() => ({
  bulkUpdate: vi.fn(), bulkTag: vi.fn(), bulkDelete: vi.fn(), bulkReassign: vi.fn(),
}));
vi.mock('../use-cases/bulk-records.use-case.js', () => ({ createBulkRecordsUseCase: () => handlers }));

it('accepts contact permissions alone and requires every entity grant for mixed requests', async () => {
  const app = Fastify();
  const permissions = ['contacts:update', 'contacts:delete'];
  app.addHook('onRequest', async req => {
    Object.assign(req, { user: { sub: 'actor', tenantId: 'tenant', roles: ['manager'], permissions } });
  });
  await registerBulkRoutes(app, {} as never, {} as never);
  const post = (action: string, body: object) => app.inject({
    method: 'POST', url: '/api/v1/bulk/' + action, headers: { authorization: 'Bearer caller' },
    payload: { ids: ['one'], entityType: 'contact', ...body },
  });
  try {
    expect((await post('tag', { addTags: ['buyer'] })).statusCode).toBe(200);
    expect((await post('update', { updates: { city: 'Cairo' } })).statusCode).toBe(200);
    expect((await post('delete', {})).statusCode).toBe(200);
    expect((await post('delete', { entityType: 'deal' })).statusCode).toBe(403);
    expect((await post('reassign', { entityType: 'all', toUserId: 'owner' })).statusCode).toBe(403);
    expect(handlers.bulkReassign).not.toHaveBeenCalled();
    permissions.push('deals:update', 'leads:update', 'accounts:update');
    expect((await post('reassign', { entityType: 'all', toUserId: 'owner' })).statusCode).toBe(200);
    expect(handlers.bulkReassign).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ authorization: 'Bearer caller' }));
  } finally {
    await app.close();
  }
});
