import { afterEach, expect, it, vi } from 'vitest';
import { caller } from '../../caller.js';
import { createHttpRecordSource, createMetadataFieldCatalog } from '../record-source.js';
import { matchesCondition } from '../definition.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('follows CRM pagination past a fully filtered page and preserves caller scope', async () => {
  vi.stubEnv('CONTACTS_SERVICE_URL', 'http://crm');
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ success: true, data: { data: [], hasNextPage: true } }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { data: [{ id: 'visible' }], hasNextPage: false } }));
  vi.stubGlobal('fetch', fetcher);
  const records = await caller.run('Bearer test', () => createHttpRecordSource().list('t', 'contact'));
  expect(records).toEqual([{ id: 'visible' }]);
  expect(fetcher).toHaveBeenLastCalledWith('http://crm/api/v1/contacts?page=2&limit=100',
    expect.objectContaining({ headers: { authorization: 'Bearer test', 'x-tenant-id': 't' } }));
});

it('uses metadata API keys and nested custom values without shadowing CRM fields', async () => {
  vi.stubEnv('METADATA_SERVICE_URL', 'http://metadata');
  const fetcher = vi.fn().mockResolvedValue(Response.json({ data: [{ name: 'Customer tier', apiKey: 'tier' }] }));
  vi.stubGlobal('fetch', fetcher);
  const fields = await caller.run('Bearer test', () => createMetadataFieldCatalog().fieldsFor('t', 'contact'));
  expect(fields).toEqual(['tier']);
  expect(fetcher.mock.calls[0][0]).toBe('http://metadata/api/v1/custom-fields?entityType=contact');
  const condition = { field: 'tier', operator: 'eq' as const, value: 'gold' };
  expect(matchesCondition({ customFields: { tier: 'gold' } }, condition)).toBe(true);
  expect(matchesCondition({ tier: 'silver', customFields: { tier: 'gold' } }, condition)).toBe(false);
});
