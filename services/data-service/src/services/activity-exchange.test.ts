import { afterEach, expect, it, vi } from 'vitest';
import { createCrmRow } from './import-crm.js';
import { previewCrm } from './import-preview.js';
import { createExportService } from './export.service.js';

const job = { tenantId: 'tenant', createdBy: 'clp3j12wx0000abcd01234567', module: 'tasks' };
const accountId = 'clp3j12wx0000abcd01234568';
const row = { accountId, subject: 'Review', dueDate: '2028-02-29' };
afterEach(() => { vi.unstubAllGlobals(); });

it('verifies the account as the caller and pins task ownership and type', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ success: true, data: { id: accountId, tenantId: job.tenantId } }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { id: 'task' } }));
  vi.stubGlobal('fetch', fetch);
  await createCrmRow(job, { ...row, ownerId: 'other', type: 'MEETING' }, 'Bearer actor', new Set());
  expect(fetch.mock.calls[0]![0]).toContain('/accounts/' + accountId);
  expect(fetch.mock.calls[0]![1].headers.authorization).toBe('Bearer actor');
  expect(fetch.mock.calls[1]![0]).toMatch(/\/activities$/);
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({
    type: 'TASK', ownerId: job.createdBy, priority: 'NORMAL', dueDate: '2028-02-29T00:00:00.000Z',
  });
});

it('refuses to attach work to an inaccessible account', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: { id: accountId, tenantId: 'other' } }));
  vi.stubGlobal('fetch', fetch);
  await expect(createCrmRow(job, row, 'Bearer actor', new Set())).rejects.toThrow('Account unavailable');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('previews invalid dates, unsafe communication types and existing activities separately', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: {
    data: [{ ...row, type: 'CALL', dueDate: '2028-02-29T00:00:00Z' }], totalPages: 1,
  } }));
  vi.stubGlobal('fetch', fetch);
  const csv = ['type,accountId,subject,dueDate', 'CALL,' + accountId + ',Review,2028-02-29',
    'EMAIL,' + accountId + ',Review,2028-02-29', 'CALL,' + accountId + ',Review,2027-02-29'];
  const result = await previewCrm({ ...job, module: 'activities' }, 'Bearer actor', Buffer.from(csv.join('\n')),
    { type: 'type', subject: 'subject', accountId: 'accountId', dueDate: 'dueDate' });
  expect(result.invalid?.map(item => item.row)).toEqual([3, 4]);
  expect(result.duplicates).toMatchObject([{ row: 2 }]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

const service = createExportService({} as never);
it.each(['invoices', 'products', 'quotes', 'contracts', 'rfqs', 'orders', 'subscriptions', 'campaigns', 'knowledge'])(
  'projects only approved %s columns in CSV and workbook data', async module => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: [
      { id: 'record', tenantId: 'tenant', cost: 'hidden', lineItems: ['hidden'], customFields: { name: 'hidden' } },
    ] })));
    for (const format of ['csv', 'json'] as const) {
      const result = await service.exportData('tenant', module, {}, undefined, format, 'Bearer actor');
      expect(result.payload).toContain('record');
      expect(result.payload).not.toContain('hidden');
      await expect(service.exportData('tenant', module, {}, ['cost'], format, 'Bearer actor')).rejects.toThrow('Unsupported');
    }
  });

it('pins statement filters for representatives and refuses unexpected owners or truncated statements', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'record', ownerId: 'other' }] }))
    .mockResolvedValueOnce(Response.json({ data: Array(500).fill({ ownerId: 'actor' }) }));
  vi.stubGlobal('fetch', fetch);
  for (let i = 0; i < 2; i++) {
    await expect(service.exportData('tenant', 'commissions', { ownerId: 'other' }, undefined, 'json', 'Bearer actor', { sub: 'actor' })).rejects.toThrow('complete statement');
    expect(fetch.mock.calls[i]![0]).toContain('ownerId=actor');
  }
});

it('exports adjustment, hold and revision only within the authorized commission scope',async () => {
  const record = {id:'s',ownerId:'rep',adjustmentDue:'35.25',holdReason:'Pending credit',updatedAt:'2026-12-10T00:00:00Z',privateNote:'Hidden'};
  const fetch = vi.fn(async () => Response.json({data:[record]}));
  vi.stubGlobal('fetch',fetch);
  const download = (sub:string, roles:string[]) => service.exportData('tenant','commissions',{ownerId:'rep'},undefined,'csv','Bearer token',{sub,roles});
  for (const file of [await download('rep',[]),await download('admin',['ADMIN'])]) {
    expect(file.payload).toContain('adjustmentDue');
    expect(file.payload).toContain('35.25');
    expect(file.payload).toContain('Pending credit');
    expect(file.payload).toContain('2026-12-10');
    expect(file.payload).not.toContain('Hidden');
  }
  await expect(download('other',['SALES_REP'])).rejects.toThrow('complete statement');
});
