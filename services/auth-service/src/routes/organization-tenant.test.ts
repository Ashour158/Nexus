import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { registerDepartmentsRoutes } from './departments.routes.js';
import { registerLevelsRoutes } from './levels.routes.js';

it.each([
  { route: 'departments', body: { name: 'Sales' }, register: registerDepartmentsRoutes },
  { route: 'levels', body: { name: 'Director', rank: 1 }, register: registerLevelsRoutes },
])('creates $route and its audit entry only in the authenticated workspace', async ({ route, body, register }) => {
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  app.addHook('preHandler', async request => {
    Object.assign(request, {
      user: { sub: 'admin', tenantId: 'verified', roles: ['ADMIN'], permissions: ['*'] },
      requestContext: { set: vi.fn() },
    });
  });
  const create = vi.fn().mockResolvedValue({ id: 'record' });
  const audit = vi.fn();
  try {
    await register(app, { department: { create }, level: { create }, auditLog: { create: audit } } as never);
    const url = '/api/v1/' + route;
    const response = await app.inject({ method: 'POST', url, headers: { 'x-tenant-id': 'foreign' }, payload: body });
    expect(response.statusCode).toBe(201);
    expect(create).toHaveBeenCalledWith({ data: { ...body, tenantId: 'verified' } });
    expect(audit).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId: 'verified', resourceId: 'record' }) });
    const rejected = await app.inject({ method: 'POST', url, payload: { ...body, tenantId: 'foreign' } });
    expect([400, 422]).toContain(rejected.statusCode);
    expect(create).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});

it('rejects a foreign or inactive head on department creation and edit',async () => {
  const app = Fastify();
  app.addHook('preHandler', async req => {
    Object.assign(req, {user:{tenantId:'allowed',sub:'admin',roles:['ADMIN'],permissions:['*']},requestContext:{set:vi.fn()}});
  });
  const member = vi.fn().mockResolvedValue(null);
  const write = vi.fn();
  try {
    await registerDepartmentsRoutes(app, {
      user:{findFirst:member}, department:{findFirst:async()=>({id:'sales'}),create:write,update:write},
    } as never);
    for(const method of ['POST','PATCH'] as const){
      const url='/api/v1/departments'+(method==='POST'?'':'/sales');
      const response=await app.inject({method,url,payload:{name:'Sales',headUserId:'unavailable'}});
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('INVALID_DEPARTMENT_HEAD');
    }
    expect(member).toHaveBeenCalledWith({where:{tenantId:'allowed',id:'unavailable',isActive:true,identitySyncPending:false},select:{id:true}});
    expect(write).not.toHaveBeenCalled();
  } finally {await app.close();}
});
