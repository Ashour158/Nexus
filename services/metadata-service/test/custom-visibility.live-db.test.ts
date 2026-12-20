import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { PrismaClient } from '../../../node_modules/.prisma/metadata-client/index.js';
import { registerCustomModulesRoutes } from '../src/routes/custom-modules.routes.js';
import { registerSearchRoutes } from '../../search-service/src/routes/search.routes.js';
import { executeReport } from '../../reporting-service/src/lib/report-engine.js';

const suite = process.env.NEXUS_TEST_METADATA_DATABASE_URL;
const url = suite ?? process.env.QA_FORECAST_METADATA_DATABASE_URL;
const fixturePath = suite ? '/nexus_suite_metadata_service' : '/qa_forecast_metadata';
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
