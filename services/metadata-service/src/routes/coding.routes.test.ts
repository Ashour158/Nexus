import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { registerCodingRoutes } from './coding.routes.js';
import type { MetadataPrisma } from '../prisma.js';

afterEach(()=>vi.unstubAllEnvs());

it('requires service credentials and tenant agreement for automatic registration', async () => {
  const app=Fastify();
  const findFirst=vi.fn().mockResolvedValue({code:'DEAL-1',id:'id'});
  await registerCodingRoutes(app,{codingAllocationLog:{findFirst}} as unknown as MetadataPrisma);
  const payload={tenantId:'tenant',entityId:'deal',actorId:'user'};
  const url='/api/v1/internal/codes/DEAL/register';
  const token='test-register-token';
  vi.stubEnv('INTERNAL_SERVICE_TOKEN',token);
  try {
    expect((await app.inject({method:'POST',url,payload})).statusCode).toBe(401);
    const headers={'x-tenant-id':'other','x-service-token':token};
    expect((await app.inject({method:'POST',url,payload,headers})).statusCode).toBeGreaterThanOrEqual(400);
    expect(findFirst).not.toHaveBeenCalled();
    headers['x-tenant-id']='tenant';
    expect((await app.inject({method:'POST',url,payload,headers})).json().data.code).toBe('DEAL-1');
    expect(findFirst).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});

it('scopes archive and restore to the admin tenant and requires the expected prior state', async()=>{
  const app=Fastify();
  const updateMany=vi.fn().mockResolvedValue({count:1});
  const permissions=['settings:read'];
  const roles=['ADMIN'];
  app.addHook('preHandler',async req=>{
    Object.assign(req,{user:{tenantId:'tenant',sub:'admin',roles,permissions}});
  });
  await registerCodingRoutes(app,{codingAllocationLog:{updateMany}} as unknown as MetadataPrisma);
  const url='/api/v1/coding-rules/register/records/clqnr8jft0000cq7yr9b3az2b';
  const move=(archive:boolean)=>app.inject({method:'PATCH',url,payload:{archive}});
  try {
    expect((await move(true)).statusCode).toBe(403);
    expect(updateMany).not.toHaveBeenCalled();
    permissions.push('settings:update');
    expect((await move(true)).statusCode).toBe(403);
    expect((await move(false)).statusCode).toBe(403);
    expect(updateMany).not.toHaveBeenCalled();
    roles.push('SUPER_ADMIN');
    expect((await move(true)).statusCode).toBe(200);
    expect(updateMany.mock.calls[0]?.[0]).toMatchObject({where:{tenantId:'tenant',archivedAt:null},data:{archivedBy:'admin'}});
    expect((await move(false)).statusCode).toBe(200);
    expect(updateMany.mock.calls[1]?.[0]).toMatchObject({where:{tenantId:'tenant',archivedAt:{not:null}},data:{archivedAt:null,restoredBy:'admin'}});
    updateMany.mockResolvedValueOnce({count:0});
    expect((await move(false)).statusCode).toBe(409);
  } finally {await app.close();}
});

it('refuses rule changes by a settings administrator even with wildcard access', async () => {
  const app = Fastify();
  app.addHook('preHandler', async req => {
    Object.assign(req, {user:{tenantId:'tenant',sub:'admin',roles:['ADMIN'],permissions:['*']}});
  });
  await registerCodingRoutes(app, {} as MetadataPrisma);
  const base = '/api/v1/coding-rules';
  try {
    for (const [method, suffix] of [['POST',''],['PATCH','/rule'],['POST','/rule/activate']] as const) {
      expect((await app.inject({method, url:base+suffix, payload:{}})).statusCode).toBe(403);
    }
  } finally { await app.close(); }
});

it('checks signed scope, preserves archived filings and rejects duplicate recovery inputs', async()=>{
  const app=Fastify();
  const findMany=vi.fn().mockResolvedValue([{registrationKey:'archived'}]);
  const findFirst=vi.fn().mockResolvedValue({id:'existing',code:'CONTACT-1'});
  await registerCodingRoutes(app,{codingAllocationLog:{findMany,findFirst}} as unknown as MetadataPrisma);
  const token='test-register-token';
  vi.stubEnv('INTERNAL_SERVICE_TOKEN',token);
  const post=(ids:string[],tenant='t',credential=token)=>app.inject({method:'POST',url:'/api/v1/internal/codes/CONTACT/reconcile',
    headers:{'x-service-token':credential,'x-tenant-id':tenant},payload:{tenantId:'t',records:ids.map(entityId=>({entityId}))}});
  try {
    expect((await post(['a'],'t','wrong')).statusCode).toBe(401);
    expect((await post(['a'],'other')).statusCode).toBe(400);
    expect((await post(['a','a'])).statusCode).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
    expect((await post(['archived','new'])).json().data.checked).toBe(2);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith({where:{tenantId:'t',entityType:'CONTACT',registrationKey:'new'}});
    expect(findMany.mock.calls[0][0].where).toEqual({tenantId:'t',entityType:'CONTACT',registrationKey:{in:['archived','new']}});
  } finally {await app.close();}
});

it('previews only matching active account codes without allocating missing references',async()=>{
  const app=Fastify();
  const findMany=vi.fn().mockResolvedValue([
    {registrationKey:'a',entityId:'a',code:'A1',sourceCode:null},
    {registrationKey:'b',entityId:'b',code:'B1',sourceCode:'MANUAL'},
    {registrationKey:'c',entityId:'x',code:'C1',sourceCode:null},
  ]);
  await registerCodingRoutes(app,{codingAllocationLog:{findMany}} as unknown as MetadataPrisma);
  const token='test-register-token';
  vi.stubEnv('INTERNAL_SERVICE_TOKEN',token);
  const post=(entity='ACCOUNT')=>app.inject({method:'POST',url:'/api/v1/internal/codes/'+entity+'/reconcile',
    headers:{'x-service-token':token,'x-tenant-id':'t'},payload:{
      tenantId:'t',inspectAccountCodes:true,records:['a','b','c','d'].map(entityId=>({entityId})),
    }});
  try {
    expect((await post('QUOTE')).statusCode).toBe(400);
    expect((await post()).json().data.entries).toEqual([{entityId:'a',code:'A1'}]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{
      tenantId:'t',entityType:'ACCOUNT',registrationKey:{in:['a','b','c','d']},archivedAt:null,
    }}));
  } finally { await app.close(); }
});

it('compares a tenant register without mutating the source, allocating codes or exposing unrelated filings',async()=>{
  const app=Fastify();
  const rows=[
    {registrationKey:'a',entityId:'a',code:'A1',sourceCode:null},
    {registrationKey:'b',entityId:'b',code:'B1',sourceCode:'B1',archivedAt:new Date()},
    {registrationKey:'c',entityId:'wrong',code:'SECRET',sourceCode:null},
    {registrationKey:'d',entityId:'d',code:'D1',sourceCode:'OLD'},
    {registrationKey:'e',entityId:'e',code:'E1',sourceCode:'E1'},
  ];
  const findMany=vi.fn().mockResolvedValue(rows);
  const create=vi.fn();
  await registerCodingRoutes(app,{codingAllocationLog:{findMany,create}} as unknown as MetadataPrisma);
  const token='test-register-token';
  vi.stubEnv('INTERNAL_SERVICE_TOKEN',token);
  const records=['a','b','c','d','e','f'].map(entityId=>({entityId,sourceCode:entityId==='e'?'E1':entityId==='d'?'NEW':null}));
  const post=(entity:string,extra={})=>app.inject({method:'POST',url:'/api/v1/internal/codes/'+entity+'/reconcile',
    headers:{'x-service-token':token,'x-tenant-id':'t'},payload:{tenantId:'t',inspectFilings:true,records,...extra}});
  try {
    expect((await post('ACCOUNT',{inspectAccountCodes:true})).statusCode).toBe(400);
    const res=await post('ACCOUNT');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json().data.entries.map((e:{status:string})=>e.status)).toEqual([
      'uncoded','archived','conflict','changed','matched','missing',
    ]);
    expect(res.body).not.toContain('SECRET');
    expect((await post('QUOTE')).json().data.entries[0].status).toBe('matched');
    expect(findMany.mock.calls[0][0].where).toEqual({tenantId:'t',entityType:'ACCOUNT',registrationKey:{in:['a','b','c','d','e','f']}});
    expect(create).not.toHaveBeenCalled();
  } finally {await app.close();}
});
