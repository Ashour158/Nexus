import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerRolesRoutes } from './roles.js';
import { registerUsersRoutes } from './users.routes.js';
import { globalErrorHandler } from '@nexus/service-utils';

const id = 'clp3j12wx0000abcd01234567';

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
