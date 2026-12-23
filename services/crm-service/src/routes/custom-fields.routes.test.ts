import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerFieldPermissionsRoutes } from './field-permissions.routes.js';
import { registerCustomFieldsRoutes } from './custom-fields.routes.js';
import { isRecordField } from '../lib/field-catalog.js';

describe('Field catalog', () => {
  it('keeps the other grant on toggle and revives retired rules using the composite tenant key', async () => {
    const app = Fastify();
    app.addHook('onRequest', async req => {
      Object.assign(req, {user:{sub:'actor',tenantId:'alpha',permissions:['settings:update']}});
    });
    const upsert = vi.fn().mockResolvedValue({id:'rule'});
    const findFirst = vi.fn().mockResolvedValueOnce({canRead:false,canEdit:true}).mockResolvedValueOnce(null);
    await registerFieldPermissionsRoutes(app,{fieldPermission:{findFirst,upsert}} as never);
    const save = () => app.inject({method:'POST',url:'/api/v1/field-permissions',
      payload:{module:'deal',field:'amount',roleName:'SALES_REP',canEdit:false}});
    try {
      expect((await save()).statusCode).toBe(200);
      expect(upsert.mock.calls[0]?.[0].update).toEqual({canRead:false,canEdit:false,deletedAt:null});
      expect((await save()).statusCode).toBe(201);
      expect(upsert.mock.calls[1]?.[0].where.tenantId_module_field_roleName).toMatchObject({tenantId:'alpha',field:'amount'});
      expect(upsert.mock.calls[1]?.[0].update.deletedAt).toBeNull();
    } finally { await app.close(); }
  });
  it('only accepts real CRM properties as field grant keys', () => {
    expect(isRecordField('deal','amount')).toBe(true);
    expect(isRecordField('contact','Phone Number')).toBe(false);
    expect(isRecordField('deal','missing')).toBe(false);
    expect(isRecordField('contact','toString')).toBe(false);
  });
  it('rejects empty and duplicate dropdowns and keeps retired data separate on reuse', async () => {
    const app = Fastify();
    app.addHook('onRequest', async req => {
      Object.assign(req, { user: { sub:'actor', tenantId:'alpha', permissions:['settings:update'] } });
    });
    const create = vi.fn().mockResolvedValue({id:'new'});
    await registerCustomFieldsRoutes(app,{customFieldDefinition: {create, findFirst: async () => ({isActive:false})}} as never);
    const send = (options:string[]) => app.inject({method:'POST',url:'/api/v1/custom-fields',
      payload:{entityType:'account',fieldType:'select',name:'Tier',options}});
    try {
      for (const options of [[],['Red',' red ']]) {
        expect((await send(options)).body).toContain('remove duplicates');
      }
      expect(create).not.toHaveBeenCalled();
      expect((await send(['Red','Blue'])).statusCode).toBe(201);
      expect(create.mock.calls[0]?.[0].data).toMatchObject({tenantId:'alpha',apiKey:expect.stringMatching(/^tier_/u)});
    } finally { await app.close(); }
  });
});
