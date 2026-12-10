import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InternalServiceError,
  callInternalService,
  internalServiceHeaders,
} from '../internal-client.js';

const originalToken = process.env.INTERNAL_SERVICE_TOKEN;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('callInternalService', () => {
  beforeEach(() => {
    process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
  });
  afterEach(() => {
    if (originalToken === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
    else process.env.INTERNAL_SERVICE_TOKEN = originalToken;
    vi.restoreAllMocks();
  });

  it('sends the service token as x-service-token and never as a Bearer header', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { success: true, data: { ok: 1 } }));
    const body = await callInternalService<{ data: { ok: number } }>({
      service: 'crm-service',
      baseUrl: 'http://crm:3001',
      path: '/api/v1/internal/reporting/recipient/CONTACT/c1',
      tenantId: 'tenant-1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(body.data.ok).toBe(1);
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['x-service-token']).toBe('mesh-secret');
    expect(headers['x-tenant-id']).toBe('tenant-1');
    expect(headers.authorization).toBeUndefined();
    expect(JSON.stringify(headers)).not.toContain('Bearer');
  });

  it('refuses a user-JWT route before making the call', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, {}));
    await expect(
      callInternalService({
        service: 'crm-service',
        baseUrl: 'http://crm:3001',
        path: '/api/v1/contacts/c1',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVICE_REJECTED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('throws rather than calling with an empty credential when the token is unset', async () => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
    const fetchImpl = vi.fn(async () => jsonResponse(200, {}));
    await expect(
      callInternalService({
        service: 'crm-service',
        baseUrl: 'http://crm:3001',
        path: '/api/v1/internal/reporting/recipient/CONTACT/c1',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_TOKEN_MISSING' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('throws InternalServiceError on 401 instead of returning an empty body', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, { success: false, error: { code: 'UNAUTHORIZED' } })
    );
    const err = await callInternalService({
      service: 'crm-service',
      baseUrl: 'http://crm:3001',
      path: '/api/v1/internal/reporting/recipient/CONTACT/c1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(InternalServiceError);
    expect(err).toMatchObject({ code: 'INTERNAL_SERVICE_REJECTED', status: 401 });
  });

  it('throws UNREACHABLE when the connection fails', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(
      callInternalService({
        service: 'crm-service',
        baseUrl: 'http://crm:3001',
        path: '/api/v1/internal/reporting/recipient/CONTACT/c1',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVICE_UNREACHABLE' });
  });

  it('posts a JSON body with the content type set', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { success: true }));
    await callInternalService({
      service: 'crm-service',
      baseUrl: 'http://crm:3001/',
      path: '/api/v1/internal/reporting/query',
      method: 'POST',
      tenantId: 'tenant-1',
      body: { querySpec: { entity: 'contact' } },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://crm:3001/api/v1/internal/reporting/query');
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({ querySpec: { entity: 'contact' } });
  });

  it('internalServiceHeaders carries no Authorization', () => {
    const headers = internalServiceHeaders('t1');
    expect(Object.keys(headers).sort()).toEqual(['x-service-token', 'x-tenant-id']);
  });
});
