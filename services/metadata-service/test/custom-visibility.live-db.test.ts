import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { PrismaClient } from '../../../node_modules/.prisma/metadata-client/index.js';
import { createCustomModulesService } from '../src/services/custom-modules.service.js';
import { registerCustomModulesRoutes } from '../src/routes/custom-modules.routes.js';
import { registerCustomButtonsRoutes } from '../src/routes/custom-buttons.routes.js';
import { registerSearchRoutes } from '../../search-service/src/routes/search.routes.js';
import { registerSavedReportsRoutes } from '../../reporting-service/src/routes/saved-reports.routes.js';
import { executeReport } from '../../reporting-service/src/lib/report-engine.js';

const suite = process.env.NEXUS_TEST_METADATA_DATABASE_URL;
const url = suite ?? process.env.QA_FORECAST_METADATA_DATABASE_URL;
const fixturePath = suite ? '/nexus_suite_metadata_service' : '/qa_forecast_metadata';
it.skipIf(!url)('persists a forty-column view across sessions without crossing owners or tenants', async () => {
  const target = new URL(url!);
  if (target.hostname !== '127.0.0.1' || target.pathname !== fixturePath || target.search) throw Error('Expected an isolated metadata test database');
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const actor = { tenantId, sub: 'rep', permissions: ['data:read'], roles: ['rep'] };
  const app = Fastify();
  app.addHook('onRequest', async req => { Object.assign(req, { user: actor }); });
  try {
    await registerCustomModulesRoutes(app, prisma as never);
    const { id: moduleId } = await prisma.customModule.create({ data: { tenantId, apiName: 'Claims', label: 'Claim', pluralLabel: 'Claims' } });
    const fieldIds = Array.from({ length: 40 }, () => randomUUID());
    await prisma.customModuleField.createMany({ data: fieldIds.map((id, i) => ({
      id, tenantId, moduleId, label: 'Field ' + i, apiName: 'field' + i, type: 'TEXT',
    })) });
    const path = '/api/v1/custom-modules/' + moduleId + '/column-views';
    const save = (shared: boolean) => app.inject({ method: 'POST', url: path, payload: { name: 'Claims', shared, fieldIds } });
    const read = () => app.inject(path);
    const saved = await save(false);
    expect(saved.statusCode).toBe(201);
    const privateId = saved.json().data.id;
    expect((await save(false)).statusCode).toBe(409);
    expect((await save(true)).statusCode).toBe(403);
    actor.sub = 'admin';
    actor.permissions.push('settings:update');
    expect((await read()).json().data.views).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: path + '/' + privateId + '?version=1' })).statusCode).toBe(409);
    const sharedId = (await save(true)).json().data.id;
    const schema = createCustomModulesService(prisma as never);
    await expect(schema.removeField(tenantId, moduleId, fieldIds[0]!)).rejects.toThrow(/shared view/i);
    await expect(schema.deleteModule(tenantId, moduleId)).rejects.toThrow(/shared view/i);
    expect(await prisma.customModuleField.count({ where: { tenantId, moduleId } })).toBe(40);
    const replace = () => app.inject({ method: 'PATCH', url: path + '/' + sharedId,
      payload: { fieldIds: [...fieldIds].reverse(), version: 1 } });
    expect((await replace()).statusCode).toBe(200);
    expect((await replace()).statusCode).toBe(409);
    actor.sub = 'rep';
    actor.permissions = ['data:read'];
    const list = (await read()).json().data.views;
    expect(list).toHaveLength(2);
    expect(list).toContainEqual(expect.objectContaining({ shared: false, fieldIds }));
    expect(list).toContainEqual(expect.objectContaining({ shared: true, fieldIds: [...fieldIds].reverse() }));
    expect((await app.inject({ method: 'DELETE', url: path + '/' + sharedId + '?version=2' })).statusCode).toBe(409);
    actor.tenantId = randomUUID();
    expect((await read()).statusCode).toBe(404);
    actor.tenantId = tenantId;
    // One archived row protects both a scalar and a member of a JSON array.
    for (const type of ['PICKLIST', 'MULTISELECT']) {
      const choice = await schema.addField(tenantId, moduleId, {
        apiName: type, label: type, type, options: ['Draft', 'Final', 'Unused'],
      });
      const raw = type === 'PICKLIST' ? 'Draft' : ['Draft', 'Final'];
      const record = await prisma.customRecord.create({
        data: { tenantId, moduleId, data: { [type]: raw }, archivedAt: new Date() },
      });
      await expect(schema.updateField(tenantId, moduleId, choice.id, { options: ['Final'] }))
        .rejects.toThrow(/Migrate saved choices/);
      const changed = await schema.updateField(tenantId, moduleId, choice.id, { options: ['Final', 'Draft'] });
      expect(changed.options).toEqual(['Final', 'Draft']);
      expect((await prisma.customRecord.findUniqueOrThrow({ where: { id: record.id } })).data).toEqual({ [type]: raw });
      await prisma.customRecord.delete({ where: { id: record.id } });
      await schema.removeField(tenantId, moduleId, choice.id);
    }
    await prisma.customModuleField.delete({ where: { id: fieldIds[0]! } });
    const refreshed = (await read()).json().data.views;
    expect(refreshed[0].changed).toBe(true);
    expect(JSON.stringify(refreshed)).not.toContain(fieldIds[0]);
    await prisma.customModule.update({ where: { id: moduleId }, data: { isActive: false } });
    expect((await read()).statusCode).toBe(404);
    await prisma.customModule.delete({ where: { id: moduleId } });
    expect(await prisma.customColumnView.count({ where: { tenantId } })).toBe(0);
  } finally {
    await app.close();
    await prisma.customRecord.deleteMany({ where: { tenantId } });
    await prisma.customModuleField.deleteMany({ where: { tenantId } });
    await prisma.customModule.deleteMany({ where: { tenantId } });
    await prisma.$disconnect();
  }
}, 30000);

it.skipIf(!url)('tracks custom record access, edits, module renames and archive across search and reports', async () => {
  const target = new URL(url!);
  if (target.hostname !== '127.0.0.1' || target.pathname !== fixturePath || target.search) throw Error('Expected an isolated metadata test database');
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const metadata = Fastify();
  const search = Fastify();
  const jwt = { tenantId, sub: 'test', permissions: ['data:*'], roles: ['RESTRICTED'] };
  for (const app of [metadata,search]) app.addHook('onRequest', async req => { Object.assign(req,{ user: jwt }); });
  try {
    await registerCustomModulesRoutes(metadata, prisma as never);
    await registerSearchRoutes(search, {} as never);
    vi.stubEnv('METADATA_SERVICE_URL', await metadata.listen({ port: 0, host: '127.0.0.1' }));
    const mod = await prisma.customModule.create({ data: { tenantId, apiName: 'Claims', label: 'Claim', pluralLabel: 'Claims' } });
    const moduleId = mod.id;
    await prisma.customModuleField.create({ data: { tenantId, moduleId, label: 'Name', apiName: 'name', type: 'TEXT' } });
    await prisma.fieldPermission.create({ data: { tenantId, objectType: mod.apiName, fieldName: '*', allowedRoles: ['AUTHORIZED'] } });
    const rec = await prisma.customRecord.create({ data: { tenantId, moduleId, data: { name: 'North' } } });
    const headers = { authorization: 'Bearer scoped' };
    const lookup = async (q: string) => (await search.inject({ url: '/api/v1/search?q=' + q, headers })).json().data.custom;
    const report = () => executeReport({} as never, tenantId, { objectType: 'custom:' + moduleId, columns: ['id','name'], filters: [] }, headers);
    const patch = () => metadata.inject({ url: '/api/v1/custom-modules/' + moduleId + '/records/' + rec.id,
      method: 'PATCH', headers, payload: { values: { name: 'South' } } });
    const readModule = () => metadata.inject('/api/v1/custom-modules/' + moduleId);
    expect((await readModule()).statusCode).toBe(404);
    expect(await lookup('North')).toEqual([]);
    await expect(report()).rejects.toThrow();
    expect((await patch()).statusCode).toBe(404);
    jwt.roles = ['AUTHORIZED'];
    expect((await readModule()).json().data).toMatchObject({ id: moduleId, tenantId });
    expect(await lookup('North')).toMatchObject([{ id: rec.id, title: 'North' }]);
    expect((await patch()).statusCode).toBe(200);
    await prisma.customModule.update({ where: { id: moduleId }, data: { label: 'Incident' } });
    expect(await lookup('North')).toEqual([]);
    expect(await lookup('South')).toMatchObject([{ module: 'Incident', title: 'South' }]);
    expect((await report()).rows).toEqual([{ id: rec.id, name: 'South' }]);
    const register = async (filter: string) => (await metadata.inject({
      url: '/api/v1/custom-modules/' + moduleId + '/records?view=register&filter=' + filter,
    })).json().data;
    expect((await register('South')).data).toMatchObject([{ id: rec.id }]);
    expect((await register('North')).total).toBe(0);
    jwt.permissions = ['data:read', 'data:update:own'];
    expect((await patch()).statusCode).toBe(404);
    expect((await metadata.inject({
      url: '/api/v1/custom-modules/' + moduleId + '/records/' + rec.id + '/archive',
      method: 'POST', payload: { archived: true },
    })).statusCode).toBe(404);
    jwt.permissions = ['data:*'];
    await prisma.customModule.update({ where: { id: moduleId }, data: { isActive: false } });
    expect(await lookup('South')).toEqual([]);
    await expect(report()).rejects.toThrow();
  } finally {
    vi.unstubAllEnvs();
    await search.close();
    await metadata.close();
    const where = { tenantId };
    await prisma.customRecord.deleteMany({ where });
    await prisma.fieldPermission.deleteMany({ where });
    await prisma.customModuleField.deleteMany({ where });
    await prisma.customModule.deleteMany({ where });
    await prisma.$disconnect();
  }
}, 30000);

it.skipIf(!url)('rebuilds both parents from live links after repeated moves, currency edits, archive, restore and delete', async () => {
  const target = new URL(url!);
  if (target.hostname !== '127.0.0.1' || target.pathname !== fixturePath || target.search) throw Error('Expected an isolated metadata test database');
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const metadata = Fastify();
  const jwt = { tenantId, sub: 'rep', permissions: ['data:*'], roles: ['AUTHORIZED'] };
  metadata.addHook('onRequest', async req => { Object.assign(req, { user: jwt }); });
  try {
    await registerCustomModulesRoutes(metadata, prisma as never);
    const makeModule = (apiName: string) => prisma.customModule.create({ data: { tenantId, apiName, label: apiName, pluralLabel: apiName } });
    const parents = await makeModule('Customers');
    const children = await makeModule('Orders');
    const moduleId = children.id;
    await prisma.customModuleField.createMany({ data: [
      { tenantId, moduleId, apiName: 'link', label: 'Link', type: 'LOOKUP' },
      { tenantId, moduleId, apiName: 'amount', label: 'Amount', type: 'CURRENCY' },
      { tenantId, moduleId, apiName: 'currency', label: 'Currency', type: 'TEXT' },
      { tenantId, moduleId: parents.id, apiName: 'total', label: 'Total', type: 'ROLLUP',
        options: { rollup: { function: 'SUM', childModule: 'Orders', linkField: 'link', childField: 'amount' } } },
    ] });
    const makeParent = () => prisma.customRecord.create({ data: { tenantId, moduleId: parents.id, ownerId: 'rep', data: {} } });
    const [a,b] = await Promise.all([makeParent(),makeParent()]);
    const child = await prisma.customRecord.create({ data: { tenantId, moduleId, ownerId: 'rep', data: { link: a.id, amount: 35, currency: 'USD' } } });
    const base = '/api/v1/custom-modules/';
    const path = base + moduleId + '/records/' + child.id;
    const read = async (id: string) => (await metadata.inject({ url: base + parents.id + '/records/' + id })).json().data;
    const move = async (values: Record<string, unknown>) => expect((await metadata.inject({ method: 'PATCH', url: path, payload: { values } })).statusCode).toBe(200);
    const archive = async (archived: boolean) => expect((await metadata.inject({ method: 'POST', url: path + '/archive', payload: { archived } })).statusCode).toBe(200);
    expect((await read(a.id)).values.total).toBe(35);
    for (let i=0; i<2; i++) await move({ link: b.id });
    await move({ amount: 40, currency: 'EUR' });
    expect((await read(b.id))).toMatchObject({ values: { total: 40 }, rollups: { total: { currency: 'EUR', asOf: expect.any(String) } } });
    expect((await read(a.id)).values.total).toBe(0);
    await archive(true);
    await archive(true);
    expect((await read(b.id)).values.total).toBe(0);
    expect((await metadata.inject({ url: base + moduleId + '/records' })).json().data).toEqual([]);
    expect((await metadata.inject({ url: base + moduleId + '/records?archived=true' })).json().data).toHaveLength(1);
    await archive(false);
    expect((await read(b.id)).values.total).toBe(40);
    await prisma.customRecord.create({ data: { tenantId, moduleId, ownerId: 'other', data: { link: b.id, amount: 500, currency: 'USD' } } });
    expect(await read(b.id)).toMatchObject({ values: { total: null }, rollups: { total: { unavailable: 'Mixed or missing currency' } } });
    jwt.permissions = ['data:read:own', 'data:update'];
    expect((await read(b.id)).values.total).toBe(40);
    expect((await metadata.inject({ method: 'DELETE', url: path })).statusCode).toBe(200);
    expect((await read(b.id)).values.total).toBe(0);
    await prisma.fieldPermission.create({ data: { tenantId, objectType: 'Orders', fieldName: 'amount', allowedRoles: ['MANAGER'] } });
    expect((await read(b.id)).values.total).toBeNull();
  } finally {
    await metadata.close();
    const where = { tenantId };
    await prisma.customRecord.deleteMany({ where });
    await prisma.fieldPermission.deleteMany({ where });
    await prisma.customModuleField.deleteMany({ where });
    await prisma.customModule.deleteMany({ where });
    await prisma.$disconnect();
  }
}, 30000);

it.skipIf(!url)('limits custom corrections, grouped reports, workflow data and search to active visible records across concurrent changes', async () => {
  const target = new URL(url!);
  if (target.hostname !== '127.0.0.1' || target.pathname !== fixturePath || target.search) throw Error('Use the isolated metadata suite');
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const metadata = Fastify();
  const reporting = Fastify();
  const jwt = { tenantId, sub:'rep', permissions:['data:read:own','data:update:own','analytics:read'], roles:['TEAM'] };
  reporting.addHook('onRequest',async req=>{ Object.assign(req,{user:jwt}); });
  await registerSavedReportsRoutes(reporting,{reportAuditLog:{create:vi.fn().mockResolvedValue({})}} as never);
  metadata.addHook('onRequest', async req => { Object.assign(req,{ user:jwt }); });
  const publish = vi.fn();
  try {
    await registerCustomModulesRoutes(metadata, prisma as never);
    await registerCustomButtonsRoutes(metadata, prisma as never, {publish} as never);
    vi.stubEnv('METADATA_SERVICE_URL', await metadata.listen({port:0,host:'127.0.0.1'}));
    const mod = await prisma.customModule.create({data:{tenantId, apiName:'Repairs', label:'Repair', pluralLabel:'Repairs'}});
    const moduleId = mod.id;
    await prisma.customModuleField.createMany({ data:[
      {tenantId,moduleId,apiName:'zone',label:'Zone',type:'TEXT'},
      {tenantId,moduleId,apiName:'total',label:'Total',type:'FORMULA',formula:'1+1'},
    ]});
    await prisma.fieldPermission.create({data:{tenantId,objectType:'Repairs',fieldName:'zone',allowedRoles:['TEAM']}});
    const workflow = await prisma.customButton.create({ data:{
      tenantId,module:'custom:'+moduleId,label:'Escalate',actionType:'RUN_WORKFLOW',placement:'RECORD',
      config:{workflowId:'test-workflow'},visibilityRoles:['TEAM'],
    }});
    const make = (ownerId:string) => prisma.customRecord.create({data:{tenantId,moduleId,ownerId,data:{zone:'South'}}});
    const [a,b,c] = await Promise.all([make('rep'),make('rep'),make('other')]);
    const base = '/api/v1/custom-modules/'+moduleId+'/records';
    const link = (id: string) => metadata.inject(base+'?view=register&recordId='+id+'&pageSize=1');
    expect((await link(a.id)).json().data).toMatchObject({total:1,data:[{id:a.id}]});
    expect((await link(c.id)).json().data).toMatchObject({total:0,data:[]});
    expect((await metadata.inject(base+'/'+c.id)).statusCode).toBe(404);
    const revisions = [a,b,c].map(row => ({id:row.id,updatedAt:row.updatedAt.toISOString()}));
    const correct = (preview:boolean,rows=revisions,field='zone') => metadata.inject({
      url:base+'/correct',method:'POST',payload:{preview,rows,field,value:'North'},
    });
    const execute = () => metadata.inject({url:'/api/v1/custom-buttons/'+workflow.id+'/execute', method:'POST',
      payload:{recordId:a.id,recordData:{zone:'Forged'}}});
    expect((await correct(true)).json().data.map((row: {status:string})=>row.status)).toEqual(['ready','ready','unavailable']);
    expect((await correct(true,revisions,'total')).statusCode).toBeGreaterThanOrEqual(400);
    await prisma.customRecord.update({where:{id:b.id},data:{data:{zone:'Manual'},updatedAt:new Date(b.updatedAt.getTime()+10)}});
    const applied = (await correct(false)).json().data;
    expect(applied.map((row: {status:string})=>row.status)).toEqual(['saved','conflict','unavailable']);
    expect(applied[1].before).toBe('Manual');
    const retry = [{id:b.id,updatedAt:applied[1].updatedAt}];
    expect((await correct(true,retry)).json().data[0].status).toBe('ready');
    expect((await correct(false,retry)).json().data[0].status).toBe('saved');
    const grouped = () => executeReport({} as never,tenantId,{objectType:'custom:'+moduleId,columns:['zone','count'],groupBy:'zone',filters:[]},{authorization:'Bearer local'});
    expect((await grouped()).rows).toEqual([{zone:'North',count:2}]);
    const groupedFile = (format:string) => reporting.inject({
      url:'/api/v1/saved-reports/custom-groups/' + moduleId + '?field=zone&format=' + format,
      headers:{authorization:'Bearer local'},
    });
    expect((await groupedFile('json')).json().data.rows).toEqual([{zone:'North',count:2}]);
    expect((await groupedFile('csv')).statusCode).toBe(403);
    jwt.permissions.push('analytics:export');
    expect((await groupedFile('csv')).body).toContain('"North","2"');
    expect((await execute()).statusCode).toBe(200);
    expect(publish.mock.calls[0][1].payload.record.zone).toBe('North');
    jwt.roles=['OTHER'];
    expect((await correct(false)).statusCode).toBe(404);
    await expect(grouped()).rejects.toThrow();
    expect((await groupedFile('csv')).statusCode).toBeGreaterThanOrEqual(400);
    expect((await execute()).statusCode).toBeGreaterThanOrEqual(400);
    expect(publish).toHaveBeenCalledTimes(1);
    jwt.roles=['TEAM'];
    const search = async (q:string) => (await metadata.inject('/api/v1/custom-modules/search?q='+q)).json().data;
    for (let i=1;i<=25;i++) {
      await metadata.inject({method:'PATCH',url:base+'/'+a.id,payload:{values:{zone:'Changed'+i+'x'}}});
      expect((await search('Changed'+i+'x')).total).toBe(1);
      expect((await search('Changed'+(i-1)+'x')).total).toBe(0);
    }
    await metadata.inject({method:'DELETE',url:base+'/'+a.id});
    expect((await search('Changed')).total).toBe(0);
    expect((await grouped()).rows).toEqual([{zone:'North',count:1}]);
  } finally {
    vi.unstubAllEnvs();
    await reporting.close();
    await metadata.close();
    const where={tenantId};
    await prisma.customButton.deleteMany({where});
    await prisma.customRecord.deleteMany({where});
    await prisma.fieldPermission.deleteMany({where});
    await prisma.customModuleField.deleteMany({where});
    await prisma.customModule.deleteMany({where});
    await prisma.$disconnect();
  }
},30000);
