import { afterEach, expect, it, vi } from 'vitest';
import { createExportService } from './export.service.js';
import { previewCrm } from './import-preview.js';
import { createCrmRow } from './import-crm.js';

const job = { module: 'leads', tenantId: 'tenant', createdBy: 'clp3j12wx0000abcd01234567' };
afterEach(() => { vi.unstubAllGlobals(); });

it('previews leads and writes only through the authenticated create route', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ success: true, data: { totalPages: 1, data: [{ email: 'a@example.org' }] } }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { id: 'lead1', tenantId: 'tenant' } }));
  vi.stubGlobal('fetch', request);
  const csv = 'First,Last,Email\nAda,A,a@example.org\n=bad,B,b@example.org\nN,C,n@example.org';
  const result = await previewCrm(job, 'Bearer user', Buffer.from(csv), { First: 'firstName', Last: 'lastName', Email: 'email' });
  expect(result).toMatchObject({ duplicates: [{ row: 2 }], invalid: [{ row: 3 }] });
  await createCrmRow(job, { firstName: 'N', lastName: 'C', email: 'n@example.org' }, 'Bearer user', new Set());
  const [url, opts] = request.mock.calls[1]!;
  expect(url).toMatch(/\/leads$/);
  expect(JSON.parse(opts.body)).toMatchObject({ source: 'IMPORT', ownerId: job.createdBy });
  expect(opts.headers.authorization).toBe('Bearer user');
});

it('exports only allowed columns, honors sharing-filtered pages and refuses a foreign tenant', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: { data: [], totalPages: 2 } }))
    .mockResolvedValueOnce(Response.json({ data: { data: [{ tenantId: 'tenant', firstName: '  =bad', privateField: 'secret' }], totalPages: 2 } }))
    .mockResolvedValueOnce(Response.json({ data: [{ tenantId: 'other' }] }));
  vi.stubGlobal('fetch', request);
  const service = createExportService({} as never);
  await expect(service.exportCsv('tenant', 'leads', undefined, undefined)).rejects.toThrow('authenticated');
  const csv = await service.exportCsv('tenant', 'leads', undefined, undefined, 'Bearer user');
  expect(csv).toContain("'  =bad");
  expect(csv).not.toContain('secret');
  await expect(service.exportCsv('tenant', 'leads', undefined, undefined, 'Bearer user')).rejects.toThrow('Workspace');
});
