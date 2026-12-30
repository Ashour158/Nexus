import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerBulkRoutes } from './bulk.routes.js';

const verifyContact = vi.hoisted(() => vi.fn());
vi.mock('../lib/contact-owner.js', () => ({ verifyContactOwner: verifyContact }));

const owner = vi.hoisted(() => vi.fn());
vi.mock('../lib/lead-assignee.js', () => ({ eligibleLeadOwner: owner }));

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
    expect(verifyContact).not.toHaveBeenCalled();
    verifyContact.mockRejectedValueOnce(Object.assign(new Error('invalid contact owner'), { statusCode: 422 }));
    expect((await post('reassign', { toUserId: 'inactive' })).statusCode).toBe(422);
    expect(verifyContact).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant' }), 'Bearer caller', 'inactive');
    expect(handlers.bulkReassign).not.toHaveBeenCalled();
    permissions.push('deals:update', 'leads:update', 'accounts:update');
    owner.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await post('reassign', { entityType: 'all', toUserId: 'owner' })).statusCode).toBe(400);
    expect(owner).toHaveBeenCalledWith('owner', 'actor', 'Bearer caller', 'forDeal');
    expect(handlers.bulkReassign).not.toHaveBeenCalled();
    expect((await post('reassign', { entityType: 'all', toUserId: 'owner' })).statusCode).toBe(200);
    expect(handlers.bulkReassign).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ authorization: 'Bearer caller' }));
  } finally {
    await app.close();
  }
});
