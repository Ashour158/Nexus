import { it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerOrgRoutes } from './org.routes.js';

it('grants reporting managers only their subtree and rechecks assignments on every request', async () => {
  const user = (id: string, managerId?: string) => ({ id, firstName: id, lastName: '', profile: { managerId } });
  const users = [user('leader'), user('manager','leader'), user('rep','manager'), user('peer','leader')];
  const findMany = vi.fn(async () => users);
  const app = Fastify();
  let permissions = ['deals:read:team', 'reports:read:team'];
  app.addHook('onRequest', async req => {
    Object.assign(req, { user: { tenantId: 't', sub: 'manager', permissions } });
  });
  await registerOrgRoutes(app, { user: { findMany } } as never);
  const read = () => app.inject('/api/v1/org-chart');
  try {
    const result = (await read()).json();
    expect(result.data).toMatchObject([{ userId: 'manager', directReports: [{ userId: 'rep' }] }]);
    expect(result.meta.totalNodes).toBeUndefined();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: 't', isActive: true } }));
    users[2]!.profile.managerId = 'peer';
    expect((await read()).json().data).toMatchObject([{ userId: 'manager', directReports: [] }]);
    for (const denied of [['reports:read:team','deals:read:own'], ['users:read:own','deals:read:team']]) {
      permissions = denied;
      expect((await read()).statusCode).toBe(403);
    }
    permissions = ['users:read'];
    expect((await read()).json().data[0].userId).toBe('leader');
  } finally {
    await app.close();
  }
});
