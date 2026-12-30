import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCsv } from '../lib/csv.js';
import { createCrmRow } from './import-crm.js';
import { previewCrm } from './import-preview.js';

const job = { tenantId: 'tenant', createdBy: 'clp3j12wx0000abcd01234567', module: 'deals' };
const accountId = 'clp3j12wx0000abcd01234568';
const pipelineId = 'clp3j12wx0000abcd01234569';
const stageId = 'clp3j12wx0000abcd01234570';
const row = { name: 'Renewal', accountId, amount: '12500.45', currency: 'egp', expectedCloseDate: '2028-02-29' };
afterEach(() => { vi.unstubAllGlobals(); });

describe('CSV migration', () => {
  it('keeps the first valid source ID and prevents a stage-derived probability from causing repeat edits', async () => {
    const data = { ...row, id: 'sale', amount: 12500.45, currency: 'EGP', probability: 15, updatedAt: '2027-01-01T00:00:00Z' };
    const network = vi.fn().mockResolvedValueOnce(Response.json({ success: true, data }))
      .mockResolvedValueOnce(Response.json({ success: true, data: { data: [data], totalPages: 1 } }));
    vi.stubGlobal('fetch', network);
    const db = { crmImportIdentity: { findMany: ({ where }: { where: { keyHash: { in: string[] } } }) =>
      where.keyHash.in.map(keyHash => ({ keyHash, recordId: 'sale' })) } };
    const headers = ['name', 'accountId', 'amount', 'currency', 'probability', 'externalId'];
    const csv = [headers.join(','), ...['1.001', '12500.45', '1'].map(amount =>
      ['Renewal', accountId, amount, 'EGP', 50, 'old-1'].join(','))].join('\n');
    const plan = await previewCrm(job, 'Bearer user', Buffer.from(csv),
      Object.fromEntries(headers.map(field => [field, field])), undefined, db as never);
    expect(plan.invalid?.map(item => item.row)).toEqual([2, 4]);
    expect(plan.changes).toMatchObject([{ row: 3, review: { fields: [] } }]);
    expect(network).toHaveBeenCalledTimes(2);
  });

  it('keeps invalid rows separate from existing contacts before submission', async () => {
    const csv = ['First,Last,Account,Email', 'Alice,A,' + accountId + ',new@example.org',
      'Bob,B,' + accountId + ',invalid', 'C,C,' + accountId + ',old@example.org',
      'D,,' + accountId + ',new@example.org'].join('\n');
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json({ success:true,
      data:{data:[{email:'old@example.org'}], totalPages:1} })));
    const result = await previewCrm({...job,module:'contacts'},'Bearer token',Buffer.from(csv),
      {First:'firstName', Last:'lastName', Account:'accountId', Email:'email'});
    expect(result.totalRows).toBe(4);
    expect(result.invalid?.map(row=>row.row)).toEqual([3,5]);
    expect(result.duplicates.map(row=>row.row)).toEqual([4]);
  });

  it('reads BOM, multiline and double-quoted cells without trimming data', () => {
    expect(parseCsv('\uFEFFName,Note,End\r\n"Acme, Inc"," a ""quote""\r\nb ",""').rows)
      .toEqual([{ Name: 'Acme, Inc', Note: ' a "quote"\r\nb ', End: '' }]);
  });
  it.each(['A,B\r\na"b,c', 'A,B\r\n"x"q,y', 'A,B\r\n"x,y', 'A,B\r\na', 'A,B\r\na,b,c', 'A,A\r\nx,y', 'A,B\rx,y'])(
    'rejects malformed CSV %j', csv => expect(() => parseCsv(csv)).toThrow()
  );
  it('flags duplicates within the file and visible CRM records without issuing creates', async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: true, data: { totalPages: 2, data: [] } }))
      .mockResolvedValueOnce(Response.json({ success: true, data: { totalPages: 2, data: [{ ...row, tenantId: job.tenantId }] } }));
    vi.stubGlobal('fetch', transport);
    const csv = ['Opportunity,Account,Amount,Currency', 'Renewal,' + accountId + ',12,USD',
      ' renewal ,' + accountId + ',12,USD', 'Renewal,clp3j12wx0000abcd01234571,12,USD'].join('\r\n');
    const result = await previewCrm(job, 'Bearer user', Buffer.from(csv), {
      Opportunity: 'name', Account: 'accountId', Amount: 'amount', Currency: 'currency',
    });
    expect(result.invalid ?? []).toEqual([]);
    expect(result).toMatchObject({ totalRows: 3, duplicates: [{ row: 2 }, { row: 3, originalRow: 2 }] });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[0]?.[1]).not.toHaveProperty('body');
    expect(transport.mock.calls[1]?.[1].headers).toMatchObject({ authorization: 'Bearer user', 'x-tenant-id': 'tenant' });
  });
  it('uses the first open stage, verifies ownership and persists the exact amount', async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: true, data: [{ isDefault: true, id: pipelineId, stages: [{ isWon: true }, { id: stageId }] }] }))
      .mockResolvedValueOnce(Response.json({ success: true, data: { id: 'sale', tenantId: 'tenant' } }));
    vi.stubGlobal('fetch', transport);
    await createCrmRow(job, row, 'Bearer user', new Set());
    expect(transport.mock.calls[0]?.[0]).toMatch(/\/pipelines$/);
    expect(transport.mock.calls[1]?.[0]).toMatch(/\/deals$/);
    expect(JSON.parse(transport.mock.calls[1]?.[1].body)).toMatchObject({
      amount: 12500.45, accountId, pipelineId, stageId, currency: 'EGP', ownerId: job.createdBy,
      expectedCloseDate: '2028-02-29T00:00:00.000Z',
    });
  });
  it('does not silently round, fill invalid dates or guess a missing stage', async () => {
    const transport = vi.fn();
    vi.stubGlobal('fetch', transport);
    for (const change of [{ amount: '1.001' }, { amount: '9007199254740993.01' }, { stageId }, { expectedCloseDate: '2027-02-29' }]) {
      await expect(createCrmRow(job, { ...row, ...change }, 'Bearer user', new Set())).rejects.toThrow();
    }
    expect(transport).not.toHaveBeenCalled();
  });
});
