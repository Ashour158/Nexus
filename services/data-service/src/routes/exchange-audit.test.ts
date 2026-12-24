import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { registerExportRoutes } from './export.routes.js';
import { callInternalService } from '@nexus/service-utils';
vi.mock('@nexus/service-utils', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/service-utils')>(),
  callInternalService: vi.fn(async () => ({success:true})),
}));
import { createImportService } from '../services/import.service.js';

const tenantId = 'tenant';
const moduleId = 'clp3j12wx0000abcd01234567';
afterEach(() => { vi.unstubAllGlobals(); });

it('exports active custom module fields under actor permissions and records a non-PII receipt', async () => {
  const app = Fastify();
  const permissions: string[] = [];
  app.addHook('onRequest', async req => {
    Object.assign(req, { user: { sub: 'actor', tenantId, permissions } });
  });
  const create = vi.fn();
  await registerExportRoutes(app, { fieldAuditLog: { create } } as never);
  const network = vi.fn()
    .mockResolvedValueOnce(Response.json({ success: true, data: { id: moduleId, tenantId, isActive: true } }))
    .mockResolvedValueOnce(Response.json({ success: true, data: ['TEXT', 'PHONE', 'FORMULA'].map(type => ({
      tenantId, moduleId, type, apiName: type.toLowerCase(),
    })) }))
    .mockResolvedValueOnce(Response.json({ success: true,
      data: [{ id: 'r1', tenantId, moduleId, data: { text: 'visible', phone: 'secret', formula: 'secret', dropped: 'secret' } }],
      pagination: { page: 1, totalPages: 1, total: 1 },
    }));
  vi.stubGlobal('fetch', network);
  const post = () => app.inject({ url: '/api/v1/export/custom-records', method: 'POST',
    headers: { authorization: 'Bearer actor' }, payload: { filters: { moduleId } } });
  try {
    expect((await post()).statusCode).toBe(403);
    expect(network).not.toHaveBeenCalled();
    permissions.push('data:export');
    const response = await post();
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('visible');
    expect(response.body).not.toContain('secret');
    expect(callInternalService).toHaveBeenCalledWith(expect.objectContaining({
    tenantId, path:'/api/v1/internal/setup-audit', body:expect.objectContaining({
      userId:'actor',action:'EXPORT',resource:'DataExport',
      newValue:expect.objectContaining({module:'custom-records',moduleId}),
    }),
  }));
  expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({
      tenantId, module: 'data-exchange', changedBy: 'actor', fieldName: 'export.prepared',
    }) });
    expect(JSON.stringify(create.mock.calls)).not.toContain('visible');
    expect(network.mock.calls[2]![1].headers.Authorization).toBe('Bearer actor');
    create.mockRejectedValueOnce(new Error('audit unavailable'));
    network.mockResolvedValueOnce(Response.json({ success: true, data: [{ id: 'record', tenantId, subject: 'private' }] }));
    const blocked = await app.inject({ url: '/api/v1/export/tasks', method: 'POST',
      headers: { authorization: 'Bearer actor' }, payload: {} });
    expect(blocked.statusCode).toBe(500);
    expect(blocked.body).not.toContain('private');
    expect(network.mock.calls[3]![0]).toContain('/activities?');
    expect(network.mock.calls[3]![0]).toContain('type=TASK');
  } finally {
    await app.close();
  }
});

it('records enqueue and mixed import totals in the same transactions as the job changes', async () => {
  const state: Record<string, unknown> = { id: 'job' };
  const db = {
    $transaction: vi.fn(async fn => fn(db)),
    importJob: {
      create: vi.fn(async ({ data }) => Object.assign(state, data)),
      findUnique: vi.fn(async () => state),
      update: vi.fn(async ({ data }) => Object.assign(state, data)),
    },
    fieldAuditLog: { create: vi.fn() },
  };
  const request = vi.fn().mockResolvedValue(Response.json({ success: true, data: { tenantId, id: 'lead' } }));
  vi.stubGlobal('fetch', request);
  const service = createImportService(db as never);
  const job = await service.createJob(tenantId, 'leads', 'file.csv', moduleId, {});
  await service.processJob(job.id, Buffer.from('firstName,lastName\nAda,X\nBob,'), undefined, 'Bearer actor');
  expect(db.$transaction).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
  expect(db.fieldAuditLog.create.mock.calls.map(([{ data }]) => data.fieldName)).toEqual(['import.queued', 'import.finished']);
  expect(state).toMatchObject({ imported: 1, failed: 1, status: 'COMPLETED' });
});

it('limits downloaded rows and workbook receipt to the exact permitted selection', async () => {
  const app = Fastify();
  app.addHook('onRequest', async req => {
    Object.assign(req, { user: { sub: 'actor', tenantId, permissions: ['data:export'] } });
  });
  const create = vi.fn();
  await registerExportRoutes(app, { fieldAuditLog: { create } } as never);
  const source = [{ id: 'a', tenantId, firstName: 'Excluded' }, { id: 'b', tenantId, firstName: 'Included' }];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: source })));
  const post = (recordIds: string[]) => app.inject({ url: '/api/v1/export/leads', method: 'POST',
    headers: { authorization: 'Bearer actor' }, payload: { recordIds, format: 'json', workbook: true } });
  try {
    const file = await post(['b']);
    expect(file.statusCode).toBe(200);
    expect(file.headers['x-export-rows']).toBe('1');
    expect(file.json()).toHaveLength(1);
    expect(file.body).not.toContain('Excluded');
    expect(JSON.parse(create.mock.calls[0][0].data.newValue)).toMatchObject({ rows: 1, format: 'xlsx' });
    for (const ids of [[], ['b', 'missing'], ['b', 'b'], Array(5001).fill('b')]) {
      expect((await post(ids)).statusCode).toBeGreaterThanOrEqual(400);
    }
    expect(create).toHaveBeenCalledOnce();
  } finally { await app.close(); }
});
