import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerRolesRoutes } from './roles.js';
import { registerSessionVersionGuard } from '../lib/session-version.js';
import { registerUsersRoutes } from './users.routes.js';
import { globalErrorHandler, PERMISSIONS, publishAccessState, ROLE_PERMISSIONS } from '@nexus/service-utils';

vi.mock('@nexus/service-utils', async load => ({
  ...await load<typeof import('@nexus/service-utils')>(),
  publishAccessState: vi.fn(async () => undefined),
}));

const id = 'clp3j12wx0000abcd01234567';

it('delegates role operations independently and invalidates the reader session on removal', async () => {
  const app = Fastify();
  const tenantId = 'workspace';
  const builtIn = { id: 'clp3j12wx0000abcd01234568', name: 'ADMIN', isSystem: true, permissions: [] };
  const custom = { id, name: 'Role reader', isSystem: false, permissions: ['roles:read'], updatedAt: new Date() };
  const admin = { tenantId, sub: 'admin', accessVersion: 1, permissions: ROLE_PERMISSIONS.ADMIN! };
  const reader = { tenantId, sub: 'member', accessVersion: 4, permissions: [...custom.permissions] };
  const editor = { tenantId, sub: 'editor', accessVersion: 1, permissions: ['roles:read', 'roles:update'] };
  let actor = reader;
  let version = reader.accessVersion;
  const tx = {
    role: {
      count: async () => 2,
      findMany: async () => [builtIn, custom],
      findUnique: async ({ where }: {where: {id: string}}) => where.id === id ? custom : builtIn,
      create: vi.fn(async () => custom),
      update: vi.fn(async ({ data }) => Object.assign(custom, data)),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    user: {
      findFirst: async () => ({ accessVersion: actor.sub === reader.sub ? version : 1 }),
      updateMany: vi.fn(async () => { version++; }),
      findMany: async () => [{ id: reader.sub, accessVersion: version, isActive: true }],
    },
  };
  const db = {
    ...tx, invitation: { count: async () => 0 }, auditLog: { create: vi.fn() },
    $transaction: async (run: (client: typeof tx) => unknown) => run(tx),
  };
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => { Object.assign(req, { user: actor }); });
  registerSessionVersionGuard(app, db as never);
  await registerRolesRoutes(app, db as never, { log: vi.fn() } as never);
  const url = '/api/v1/roles';
  const payload = { name: custom.name, permissions: ['roles:read'] };
  try {
    const matrix = (await app.inject({ url: url + '/permissions/matrix' })).json().data;
    expect(matrix.permissions.filter((p: string) => p.startsWith('roles:'))).toEqual(Object.values(PERMISSIONS.ROLES).sort());
    expect(matrix.grantablePermissions).toEqual(['roles:read']);
    expect(matrix.permissions).toContain('users:manage_roles');
    expect((await app.inject({ url })).json().data.data).toContainEqual(expect.objectContaining({ name: custom.name }));
    expect((await app.inject({ url: url + '/' + builtIn.id })).json().data.permissions).toEqual(admin.permissions);
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: url + '/' + id, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: url + '/' + id })).statusCode).toBe(403);
    for (const permission of ['users:manage_roles', 'roles:read:own']) {
      actor = { ...editor, permissions: [permission] };
      expect((await app.inject({ url })).statusCode).toBe(403);
    }
    actor = admin;
    expect((await app.inject({ method: 'PATCH', url: url + '/' + builtIn.id, payload })).statusCode).toBe(422);
    expect((await app.inject({ method: 'DELETE', url: url + '/' + builtIn.id })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(201);
    expect(tx.role.create).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId, ...payload }) });
    actor = editor;
    expect((await app.inject({ method: 'PATCH', url: url + '/' + id, payload: {permissions:['roles:delete']} })).statusCode).toBe(403);
    expect(tx.role.update).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'PATCH', url: url + '/' + id, payload: {permissions:[]} })).statusCode).toBe(200);
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { tenantId, userRoles: { some: { roleId: id } } }, data: { accessVersion: { increment: 1 } },
    });
    expect(publishAccessState).toHaveBeenCalledWith({ tenantId, sub: reader.sub, accessVersion: 5 }, true, true);
    actor = reader;
    const stale = await app.inject({ url });
    expect(stale.statusCode).toBe(401);
    expect(stale.json().error.code).toBe('SESSION_REVOKED');
    actor = { ...reader, accessVersion: version, permissions: custom.permissions };
    expect((await app.inject({ url })).statusCode).toBe(403);
    expect(tx.role.deleteMany).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

it('refuses elevated grants, self assignment and removal of an occupied role at the HTTP boundary', async () => {
  const app = Fastify();
  const permissions = ['users:update','users:manage_roles','roles:create','roles:delete','contacts:read'];
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async request => {
    Object.assign(request,{user:{tenantId:'workspace',sub:id,permissions}});
  });
  const prisma = {
    role:{
      create:vi.fn(),
      findUnique:vi.fn(async () => ({id,name:'Associate',permissions:['contacts:read']})),
      deleteMany:vi.fn(async () => ({count:0})),
    },
    invitation:{count:vi.fn(async () => 0)},
    user:{findFirst:vi.fn()},
    auditLog:{create:vi.fn()},
  };
  await registerRolesRoutes(app,prisma as never,{log:vi.fn()} as never);
  await registerUsersRoutes(app,prisma as never,{log:vi.fn()} as never);
  try {
    const grant = await app.inject({method:'POST',url:'/api/v1/roles',payload:{name:'Director',permissions:['*']}});
    expect(grant.statusCode).toBe(403);
    expect(prisma.role.create).not.toHaveBeenCalled();
    const assign = await app.inject({method:'PATCH',url:'/api/v1/users/'+id+'/roles',payload:{roleIds:[id]}});
    expect(assign.statusCode).toBe(403);
    const timezone = await app.inject({method:'PATCH',url:'/api/v1/users/'+id,payload:{timezone:'Not/AZone'}});
    expect(timezone.statusCode).toBe(422);
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    const remove = await app.inject({method:'DELETE',url:'/api/v1/roles/'+id});
    expect(remove.statusCode).toBeGreaterThanOrEqual(400);
    expect(remove.statusCode).toBeLessThan(500);
    expect(prisma.role.deleteMany).toHaveBeenCalledWith({
      where:{tenantId:'workspace',id,isSystem:false,userRoles:{none:{}}},
    });
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  } finally { await app.close(); }
});
