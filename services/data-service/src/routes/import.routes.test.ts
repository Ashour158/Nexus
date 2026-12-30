import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerImportRoutes } from './import.routes.js';

const jobs = vi.hoisted(() => ({
  createJob: vi.fn().mockResolvedValue({ id: 'job-1', status: 'PENDING' }),
  processJob: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../services/import.service.js', () => ({ createImportService: () => jobs }));

describe('Authenticated CRM import jobs', () => {
  it('enforces import permission, keeps the legacy route retired and starts one tracked CRM job', async () => {
    const app = Fastify();
    const permissions: string[] = [];
    app.addHook('onRequest', async request => {
      Object.assign(request, { user: { tenantId: 'workspace', sub: 'importer', permissions } });
    });
    await registerImportRoutes(app, {} as never, {} as never);
    const csv = 'Company\nNile Foods';
    const payload = { fileName: 'companies.csv', csvBase64: Buffer.from(csv).toString('base64'), fieldMap: { Company: 'name' } };
    const post = (url: string) => app.inject({ method: 'POST', url, headers: { authorization: 'Bearer caller' }, payload });
    try {
      expect((await post('/api/v1/import/crm/accounts')).statusCode).toBe(403);
      permissions.push('*');
      expect((await post('/api/v1/import/accounts')).statusCode).toBe(410);
      expect(jobs.createJob).not.toHaveBeenCalled();
      const response = await post('/api/v1/import/crm/accounts');
      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({ success: true, data: { id: 'job-1', status: 'PENDING' } });
      expect(jobs.createJob).toHaveBeenCalledWith('workspace', 'accounts', payload.fileName, 'importer', payload.fieldMap);
      expect(jobs.processJob).toHaveBeenCalledWith('job-1', Buffer.from(csv), undefined, 'Bearer caller');
    } finally {
      await app.close();
    }
  });

  it('checks saved templates and transformed update fields against the same values used on submission', async () => {
    const app = Fastify();
    const tenantId = 'workspace';
    const ownerId = 'clp3j12wx0000abcd01234567';
    const templateId = 'clp3j12wx0000abcd01234568';
    const mappings = [
      { sourceColumn: 'Company', targetField: 'name', transform: 'uppercase' },
      { sourceColumn: 'Key', targetField: 'externalId', transform: 'trim' },
    ];
    const findFirst = vi.fn().mockResolvedValue({ module: 'accounts', mappings });
    const findMany = vi.fn(({ where }) => [{ keyHash: where.keyHash.in[0], recordId: 'account' }]);
    const current = { id: 'account', name: 'NILE', tenantId, updatedAt: '2027-01-01T00:00:00.000Z' };
    const network = vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: current }))
      .mockResolvedValueOnce(Response.json({ success: true, data: { data: [current], totalPages: 1 } }));
    vi.stubGlobal('fetch', network);
    vi.clearAllMocks();
    try {
      app.addHook('onRequest', async req => { Object.assign(req, { user: { tenantId, sub: ownerId, permissions: ['*'] } }); });
      await registerImportRoutes(app, {
        importMappingTemplate: { findFirst }, crmImportIdentity: { findMany },
      } as never, {} as never);
      const csv = Buffer.from('Company,Key\nNile, old-1 ');
      const payload = { fileName: 'test.csv', templateId, csvBase64: csv.toString('base64') };
      const post = (path: string) => app.inject({ method: 'POST', url: '/api/v1/import/crm/' + path,
        headers: { authorization: 'Bearer caller' }, payload });
      expect((await post('contacts/preview')).statusCode).toBe(404);
      const preview = await post('accounts/preview');
      expect(preview.statusCode).toBe(200);
      expect(preview.json().data.changes).toMatchObject([{ row: 2, review: { fields: [] } }]);
      expect(findFirst).toHaveBeenCalledWith({ where: { id: templateId, tenantId } });
      expect(jobs.createJob).not.toHaveBeenCalled();
      expect((await post('accounts')).statusCode).toBe(202);
      expect(jobs.createJob).toHaveBeenCalledWith(tenantId, 'accounts', 'test.csv', ownerId, { Company: 'name', Key: 'externalId' });
      expect(jobs.processJob).toHaveBeenCalledWith('job-1', csv, { name: 'uppercase', externalId: 'trim' }, 'Bearer caller');
    } finally {
      await app.close();
      vi.unstubAllGlobals();
    }
  });
});
