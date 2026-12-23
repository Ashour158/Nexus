import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { registerGlobalSetsRoutes } from './global-sets.routes.js';
import { registerTranslationsRoutes } from './translations.routes.js';
import { createCustomModulesService } from '../services/custom-modules.service.js';
import { createGlobalSetsService } from '../services/global-sets.service.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('rejects duplicate shared options, resolves labels and sets only for the caller tenant', async () => {
  const app = Fastify();
  const findMany = vi.fn().mockResolvedValue([{id:'tier',options:['Gold','Silver']}]);
  const labels = vi.fn().mockResolvedValue([{entityKey:'account.tier',value:'Service level'}]);
  const db = {globalPicklistSet:{findMany},labelTranslation:{findMany:labels}} as never;
  await expect(createGlobalSetsService(db).createSet('tenant',{name:'Tier',options:['Gold','Gold'],isActive:true})).rejects.toThrow(/duplicate/);
  await registerGlobalSetsRoutes(app, db);
  vi.stubEnv('INTERNAL_SERVICE_TOKEN','test-catalog');
  const request = {method:'POST' as const, url:'/api/v1/internal/field-options/resolve',payload:{ids:['tier'],locale:'en'}};
  try {
    expect((await app.inject(request)).statusCode).toBe(403);
    expect(findMany).not.toHaveBeenCalled();
    const response = await app.inject({...request,headers:{'x-tenant-id':'tenant','x-service-token':'test-catalog'}});
    expect(response.json().data.labels['account.tier']).toBe('Service level');
    expect(response.json().data.sets[0].options).toEqual(['Gold','Silver']);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:'tenant',id:{in:['tier']},isActive:true}}));
    expect(labels).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:'tenant',locale:'en',entityType:'field'}}));
  } finally { await app.close(); }
});

it('rejects invalid locales and unknown keys before saving a label', async () => {
  const app = Fastify();
  app.addHook('onRequest', async req => {
    Object.assign(req,{user:{tenantId:'tenant',permissions:['settings:update']}});
  });
  const create = vi.fn();
  const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({success:true,data:{valid:false}})));
  vi.stubEnv('INTERNAL_SERVICE_TOKEN','test-catalog');
  vi.stubGlobal('fetch',request);
  await registerTranslationsRoutes(app,{labelTranslation:{create}} as never);
  const save = (locale:string) => app.inject({method:'POST',url:'/api/v1/translations',
    payload:{entityType:'field',entityKey:'account.missing',locale,value:'Invalid'}});
  try {
    expect((await save('!!not a locale!!')).statusCode).toBeGreaterThanOrEqual(400);
    expect(request).not.toHaveBeenCalled();
    expect((await save('en')).body).toContain('Unknown field key');
    expect(create).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

it('reorders a verified tenant module in one callback transaction and refuses duplicates', async () => {
  const updateMany = vi.fn().mockResolvedValue({count:1});
  const db = {
    customModule:{findFirst:vi.fn().mockResolvedValue({id:'module'})},
    customModuleField:{findMany:vi.fn().mockResolvedValue([{id:'one'},{id:'two'}])},
    $transaction:vi.fn(async fn => fn({customModuleField:{updateMany}})),
  };
  const service = createCustomModulesService(db as never);
  await expect(service.reorderFields('tenant','module',[{id:'one',sortOrder:0},{id:'one',sortOrder:1}])).rejects.toThrow();
  expect(db.$transaction).not.toHaveBeenCalled();
  await service.reorderFields('tenant','module',[{id:'two',sortOrder:0},{id:'one',sortOrder:1}]);
  expect(db.$transaction).toHaveBeenCalledOnce();
  expect(updateMany).toHaveBeenCalledWith({where:{tenantId:'tenant',moduleId:'module',id:'two'}, data:{sortOrder:0}});
});
