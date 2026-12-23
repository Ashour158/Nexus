import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The routes read CRM_SERVICE_URL once, at module load, so the value has to be
// in place before the imports below evaluate.
vi.hoisted(() => {
  process.env.CRM_SERVICE_URL = 'http://crm.test';
});

import { DELETE } from './[id]/route';
import { GET, POST } from './route';

/**
 * These are the decoupling guards for field-level security.
 *
 * The screen used to read metadata-service's FieldPermission table through
 * /api/metadata/field-permissions, which nothing enforced: an administrator
 * saved a restriction, saw it listed, and the data stayed readable. crm-service's
 * FieldPermission is the table `maskFieldPermissions` and `applyFieldPermissions`
 * consult, so these tests fail if this route is ever pointed anywhere else.
 */

const CRM = 'http://crm.test';

function req(path: string, init: { method?: string; body?: string } = {}) {
  return new NextRequest(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    body: init.body,
    headers: { 'x-tenant-id': 'tenant-1', authorization: 'Bearer token-1' },
  });
}

describe('/api/crm/field-permissions', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the enforced table for one module, with the caller tenant and token', async () => {
    const rows = [{ id: 'fp-1', module: 'contact', field: 'phone', roleName: 'SALES', canRead: false, canEdit: false }];
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, data: rows }) });

    const res = await GET(req('/api/crm/field-permissions?module=contact'));
    const body = (await res.json()) as { data: typeof rows };

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${CRM}/api/v1/field-permissions?module=contact`);
    expect((init.headers as Record<string, string>)['x-tenant-id']).toBe('tenant-1');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer token-1');
    expect(body.data).toEqual(rows);
  });

  it('writes one grant through the same path, not a metadata proxy', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });

    await POST(req('/api/crm/field-permissions', { method: 'POST', body: JSON.stringify({ module: 'contact', field: 'phone', roleName: 'SALES', canRead: false }) }));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${CRM}/api/v1/field-permissions`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({ module: 'contact', field: 'phone', roleName: 'SALES', canRead: false });
  });

  it('never touches metadata-service or a GraphQL endpoint', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, data: [] }) });

    await GET(req('/api/crm/field-permissions'));
    await POST(req('/api/crm/field-permissions', { method: 'POST', body: '{}' }));

    for (const [url] of fetchMock.mock.calls as [string][]) {
      expect(url).not.toContain('metadata');
      expect(url).not.toContain('graphql');
    }
  });

  it('soft-deletes one grant by id', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, data: { id: 'fp-1' } }) });

    const res = await DELETE(req('/api/crm/field-permissions/fp-1', { method: 'DELETE' }), { params: Promise.resolve({ id: 'fp-1' }) });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];

    expect(url).toBe(`${CRM}/api/v1/field-permissions/fp-1`);
    expect(init.method).toBe('DELETE');
    expect(new Headers(init.headers).has('content-type')).toBe(false);
    expect(res.status).toBe(200);
  });
});
