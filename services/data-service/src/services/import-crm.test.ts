import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCrmRow } from './import-crm.js';

const job = { tenantId: 'tenant', createdBy: 'clp3j12wx0000abcd01234567', module: 'accounts' };
afterEach(() => { vi.unstubAllGlobals(); });

describe('CRM import', () => {
  it('forwards the caller, pins ownership and reuses the same key on retry', async () => {
    const transport = vi.fn().mockImplementation(async () => Response.json({ success: true, data: { id: 'id' } }));
    vi.stubGlobal('fetch', transport);
    const file = new Set<string>();
    const row = { name: 'Nile', ownerId: 'override', tenantId: 'override' };
    await createCrmRow(job, row, 'Bearer test', file);
    await expect(createCrmRow(job, row, 'Bearer test', file)).rejects.toThrow('Identical');
    await createCrmRow(job, row, 'Bearer test', new Set());
    const [url, options] = transport.mock.calls[0]!;
    expect(url).toMatch(/\/api\/v1\/accounts$/);
    expect(options.headers).toMatchObject({ authorization: 'Bearer test', 'x-tenant-id': job.tenantId });
    expect(JSON.parse(options.body)).toMatchObject({ name: 'Nile', ownerId: job.createdBy });
    expect(JSON.parse(options.body)).not.toHaveProperty('tenantId');
    expect(options.headers['idempotency-key']).toBe(transport.mock.calls[1]![1].headers['idempotency-key']);
  });

  it('rejects unsigned jobs and invalid contact links before transport', async () => {
    const transport = vi.fn();
    vi.stubGlobal('fetch', transport);
    await expect(createCrmRow(job, { name: 'Nile' }, undefined, new Set())).rejects.toThrow('authenticated');
    await expect(createCrmRow({ ...job, module: 'contacts' }, { firstName: 'M', lastName: 'A' }, 'Bearer test', new Set())).rejects.toThrow('accountId');
    expect(transport).not.toHaveBeenCalled();
  });

  it('does not count a denied or unconfirmed create', async () => {
    const transport = vi.fn().mockResolvedValueOnce(Response.json({ error: { message: 'Forbidden' } }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    vi.stubGlobal('fetch', transport);
    await expect(createCrmRow(job, { name: 'Nile' }, 'Bearer test', new Set())).rejects.toThrow('Forbidden');
    await expect(createCrmRow(job, { name: 'Nile' }, 'Bearer test', new Set())).rejects.toThrow('confirm');
  });
});
