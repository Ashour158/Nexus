// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from './route';

function upload(entity: string, mapping: unknown) {
  const form = new FormData();
  form.append('entityType', entity);
  form.append('mapping', JSON.stringify(mapping));
  form.append('file', new Blob(['Company\nNile Foods']), 'test.csv');
  return POST(new NextRequest('http://local.test/api/data/imports', { method: 'POST', body: form }));
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('Data import proxy', () => {
  it('uses the selected module and preserves the CSV column map', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: { id: 'job' } }, { status: 202 }));
    vi.stubGlobal('fetch', fetch);
    const res = await upload('accounts', { Company: 'name' });
    expect(await res.json()).toMatchObject({ jobId: 'job' });
    expect(fetch.mock.calls[0][0]).toMatch(/\/import\/crm\/accounts$/);
    expect(JSON.parse(fetch.mock.calls[0][1].body).fieldMap).toEqual({ Company: 'name' });
  });

  it('requires contact uploads from legacy forms to use the same durable CRM job', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({data:{id:'job'}},{status:202}));
    vi.stubGlobal('fetch', fetch);
    const form = new FormData();
    form.append('module','contacts');
    form.append('mapping',JSON.stringify({First:'firstName',Last:'lastName',Account:'accountId'}));
    form.append('file',new Blob(['First,Last,Account\nAda,Sales,account']), 'contacts.csv');
    const response = await POST(new NextRequest('http://local.test/api/data/imports',{method:'POST',body:form}));
    expect(await response.json()).toMatchObject({jobId:'job'});
    expect(fetch.mock.calls[0][0]).toMatch(/\/import\/crm\/contacts$/);
  });

  it('preserves legacy module forms and bulk response counts', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ success: true, count: 1, errors: [] }));
    vi.stubGlobal('fetch', fetch);
    const form = new FormData();
    form.append('module', 'accounts');
    form.append('mappings', JSON.stringify([{ csvColumn: 'Company', nexusField: 'name' }]));
    form.append('file', new Blob(['Company\nNile Foods']), 'test.csv');
    const response = await POST(new NextRequest('http://local.test/api/data/imports', { method: 'POST', body: form }));
    expect(await response.json()).toMatchObject({ status: 'COMPLETED', importedRows: 1, failedRows: 0 });
    expect(fetch.mock.calls[0][0]).toMatch(/\/accounts\/bulk$/);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ accounts: [{ name: 'Nile Foods' }] });
  });

  it('does not post wrong columns or acknowledge jobs with no ID', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ success: false }));
    vi.stubGlobal('fetch', fetch);
    expect((await upload('contacts', { Company: 'name' })).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect((await upload('contacts', { Surname: 'lastName', Name: 'firstName', Company: 'accountId' })).status).toBe(502);
    expect(fetch.mock.calls[0][0]).toMatch(/\/import\/crm\/contacts$/);
  });
});
