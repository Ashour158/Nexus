import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerColumnViews } from './column-views.js';

function setup() {
  const app = Fastify();
  const actor = { tenantId: 'company', sub: 'reader', roles: ['sales'], permissions: ['data:read'] };
  app.addHook('onRequest', async req => { Object.assign(req, { user: actor }); });
  const db = {
    customModule: { findMany: vi.fn().mockResolvedValue([{ id: 'm', apiName: 'Claims', isActive: true }]) },
    fieldPermission: { findMany: vi.fn().mockResolvedValue([]) },
    customModuleField: { findMany: vi.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }]) },
    customColumnView: {
      findMany: vi.fn().mockResolvedValue([{ id: 'v', name: 'Open', scope: 'shared', fieldIds: ['b','old','a'], version: 3 }]),
      create: vi.fn().mockResolvedValue({ id: 'v' }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  registerColumnViews(app, db as never);
  return { app, actor, db, views: db.customColumnView };
}

const path = '/custom-modules/m/column-views';
describe('module view authorization and conflict handling', () => {
  it('restricts scope, filters removed IDs and suppresses access after a field restriction', async () => {
    const { app, db, views } = setup();
    try {
      const result = await app.inject(path);
      expect(result.json().data).toEqual({ canShare: false, views: [
        { id: 'v', name: 'Open', version: 3, fieldIds: ['b','a'], shared: true, changed: true },
      ] });
      expect(views.findMany.mock.calls[0]![0].where).toEqual({
        tenantId: 'company', moduleId: 'm', scope: { in: ['user:reader','shared'] },
      });
      db.fieldPermission.findMany.mockResolvedValue([{ objectType: 'Claims', fieldName: 'a', allowedRoles: ['executive'] }]);
      expect((await app.inject(path)).statusCode).toBe(404);
      expect(views.findMany).toHaveBeenCalledOnce();
    } finally { await app.close(); }
  });

  it('rejects forged ownership and scope, duplicate IDs and inaccessible fields', async () => {
    const { app, actor, views } = setup();
    const save = (extra: object) => app.inject({ method: 'POST', url: path,
      payload: { name: 'Open', shared: false, fieldIds: ['a'], ...extra } });
    try {
      expect((await save({ tenantId: 'other' })).statusCode).toBe(400);
      expect((await save({ fieldIds: ['a','a'] })).statusCode).toBe(400);
      expect((await save({ fieldIds: ['outside'] })).statusCode).toBe(409);
      expect((await save({ shared: true })).statusCode).toBe(403);
      expect(views.create).not.toHaveBeenCalled();
      expect((await save({})).statusCode).toBe(201);
      actor.permissions.push('settings:update');
      expect((await save({ shared: true })).statusCode).toBe(201);
      expect(views.create.mock.calls.map(([arg]) => arg.data.scope)).toEqual(['user:reader', 'shared']);
    } finally { await app.close(); }
  });

  it('applies version and authority inside each update and removal', async () => {
    const { app, views } = setup();
    try {
      const url = path + '/v';
      expect((await app.inject({ method: 'PATCH', url, payload: { fieldIds: ['a'], version: 1 } })).statusCode).toBe(409);
      expect((await app.inject({ method: 'DELETE', url: url + '?version=1' })).statusCode).toBe(409);
      for (const write of [views.updateMany, views.deleteMany]) {
        expect(write.mock.calls[0]![0].where).toEqual({
          id: 'v', tenantId: 'company', moduleId: 'm', scope: { in: ['user:reader'] }, version: 1,
        });
      }
    } finally { await app.close(); }
  });
});
