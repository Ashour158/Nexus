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
});
