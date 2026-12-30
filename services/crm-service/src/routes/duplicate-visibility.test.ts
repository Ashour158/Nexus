import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@nexus/service-utils';
import { registerContactsRoutes } from './contacts.routes.js';
import { readableDuplicates } from '../lib/readable-duplicates.js';

vi.mock('../lib/access-context.js', () => ({ resolveSubordinateIds: async () => new Set() }));
vi.mock('../lib/sharing.js', () => ({
  filterReadableRecords: async (_db: unknown, _tenant: string, _user: unknown, _module: string, rows: { ownerId: string }[]) =>
    rows.filter(row => row.ownerId === 'self'),
}));

describe('duplicate visibility', () => {
  it.each(['contact', 'lead'])('blocks %s before lookup when only the other grant is present', async type => {
    const app = Fastify();
    const findMany = vi.fn();
    app.addHook('onRequest', async req => {
      req.user = { sub: 'self', tenantId: 'tenant', permissions: [
        type === 'contact' ? PERMISSIONS.LEADS.READ : PERMISSIONS.CONTACTS.READ,
      ] } as never;
    });
    await registerContactsRoutes(app, { lead: { findMany }, contact: { findMany } } as never, {} as never);
    try {
      const response = await app.inject({ url: '/api/v1/duplicates/check?type=' + type + '&email=test@example.test' });
      expect(response.statusCode).toBe(403);
      expect(findMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each(['contact', 'lead', 'account'] as const)('returns only readable %s cards', async module => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'a', ownerId: 'self' }, { id: 'b', ownerId: 'other' }]);
    const cards = [{ id: 'b' }, { id: 'a' }, { id: 'deleted' }];
    const result = await readableDuplicates({ [module]: { findMany } } as never, { tenantId: 'tenant' } as never, module, cards);
    expect(findMany).toHaveBeenCalledWith({ where: { tenantId: 'tenant', deletedAt: null, id: { in: ['b', 'a', 'deleted'] } } });
    expect(result).toEqual([{ id: 'a' }]);
  });
});

it('keeps contact matches tenant scoped and honors field visibility on the POST form', async () => {
  const app=Fastify();
  app.addHook('onRequest',async req=>{
    req.user={sub:'self',tenantId:'tenant',roles:['REP'],permissions:[PERMISSIONS.CONTACTS.READ]} as never;
  });
  const findMany=vi.fn().mockResolvedValue([
    {id:'a',ownerId:'self',firstName:'Maya',lastName:'Lee',email:'private@example.test'},
    {id:'b',ownerId:'other',firstName:'Other',lastName:'Person',email:'private@example.test'},
  ]);
  const fields=vi.fn().mockResolvedValue([{field:'email',canRead:false}]);
  await registerContactsRoutes(app,{contact:{findMany},fieldPermission:{findMany:fields}} as never,{} as never);
  const post=(payload:object)=>app.inject({method:'POST',url:'/api/v1/duplicates/people',payload});
  try {
    const reply = await post({type:'contact',email:'private@example.test',firstName:'Maya',lastName:'Lee'});
    expect(reply.statusCode).toBe(200);
    expect(reply.json().data.duplicates).toEqual([expect.objectContaining({id:'a',name:'Maya Lee'})]);
    expect(reply.body).not.toContain('private@example.test');
    expect(findMany.mock.calls[0]?.[0].where).toMatchObject({tenantId:'tenant',deletedAt:null,firstName:{equals:'Maya'}});
    expect(findMany.mock.calls[0]?.[0].where).not.toHaveProperty('OR');
    fields.mockResolvedValue([]);
    findMany.mockClear();
    await post({type:'contact',email:'private@example.test'});
    expect(findMany.mock.calls[0]?.[0].where.OR[0]).toEqual({emailHash:expect.any(String)});
  } finally {await app.close();}
});
