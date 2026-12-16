/**
 * The signup-time provisioning call.
 *
 * Three properties matter and none of them is visible in a diff: it addresses the
 * tenant it was given, it never throws, and a failure is logged with the tenant
 * id so a half-provisioned workspace can be found afterwards.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { provisionWorkspaceRecords } from './workspace-provisioning.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER = 'usr_admin_1';

describe('provisionWorkspaceRecords', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    process.env.CRM_SERVICE_URL = 'http://crm.test';
    process.env.INTERNAL_SERVICE_TOKEN = 'internal-token';
    delete process.env.NEXUS_PROVISION_TIMEOUT_MS;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  it('names the tenant in the body and the header, sends the owner, and sends no spec', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 201, json: async () => ({ success: true, data: { status: 'provisioned' } }) });
    const result = await provisionWorkspaceRecords({ tenantId: TENANT, ownerId: OWNER });

    expect(result.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://crm.test/api/v1/internal/workspace-provision');
    expect(init.method).toBe('POST');
    expect(init.headers['x-tenant-id']).toBe(TENANT);
    expect(init.headers['x-service-token']).toBe('internal-token');
    const body = JSON.parse(init.body);
    expect(body).toEqual({ tenantId: TENANT, ownerId: OWNER });
    // The default workspace lives in crm-service; sending a spec here would be a
    // second definition of it.
    expect(body.spec).toBeUndefined();
  });

  it('returns a failure instead of throwing, and logs the tenant id', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({ success: false, error: { message: 'boom' } }) });

    const result = await provisionWorkspaceRecords({ tenantId: TENANT, ownerId: OWNER });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
    expect(error).toHaveBeenCalled();
    expect(String(error.mock.calls[0][0])).toContain(TENANT);
    expect(String(error.mock.calls[0][0])).toContain('NOT provisioned');
  });

  it('swallows a network failure rather than failing the signup', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(provisionWorkspaceRecords({ tenantId: TENANT, ownerId: OWNER })).resolves.toMatchObject({ ok: false });
    expect(String(error.mock.calls[0][0])).toContain(TENANT);
  });

  it('is time-bounded: a hung CRM does not hold the signup open', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.NEXUS_PROVISION_TIMEOUT_MS = '25';
    fetchMock.mockImplementation(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );

    const started = Date.now();
    const result = await provisionWorkspaceRecords({ tenantId: TENANT, ownerId: OWNER });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.ok).toBe(false);
    expect(String(error.mock.calls[0][0])).toContain('timed out');
  });
});
