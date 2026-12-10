import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { registerInternalFilesRoutes } from './internal-files.routes.js';

/**
 * The internal upload surface, driven directly.
 *
 * The point of these tests is the contract a calling service depends on: a valid mesh
 * token plus a tenant header stores the bytes through the same files.uploadFile the
 * user route uses, and every other combination refuses without touching storage.
 */

const TOKEN = 'mesh-token-current';

const uploadFile = vi.fn(async (tenantId: string, uploadedBy: string, entityType: string, entityId: string) => ({
  id: 'file_1',
  storedKey: `${tenantId}/${entityType}/${entityId}/stored.pdf`,
  sizeBytes: 3,
  uploadedBy,
}));

const files = { uploadFile } as never;

let app: FastifyInstance;

beforeAll(async () => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', TOKEN);
  app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  await registerInternalFilesRoutes(app, files);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

const body = {
  entityType: 'DEAL',
  entityId: 'deal_1',
  filename: 'quote.pdf',
  mimeType: 'application/pdf',
  uploadedBy: 'usr_1',
  contentBase64: Buffer.from('abc').toString('base64'),
};

describe('POST /api/v1/internal/files/upload', () => {
  it('stores the bytes for the tenant in x-tenant-id and returns the storage key', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/files/upload',
      headers: { 'x-service-token': TOKEN, 'x-tenant-id': 'tenant_1' },
      payload: body,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      success: true,
      data: { storageKey: 'tenant_1/DEAL/deal_1/stored.pdf', fileId: 'file_1', sizeBytes: 3 },
    });
    expect(uploadFile).toHaveBeenCalledWith(
      'tenant_1',
      'usr_1',
      'DEAL',
      'deal_1',
      expect.objectContaining({ filename: 'quote.pdf', mimeType: 'application/pdf', sizeBytes: 3 })
    );
  });

  it('refuses without a service token and stores nothing', async () => {
    uploadFile.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/files/upload',
      headers: { 'x-tenant-id': 'tenant_1' },
      payload: body,
    });

    expect(res.statusCode).toBe(401);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('refuses a wrong service token and stores nothing', async () => {
    uploadFile.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/files/upload',
      headers: { 'x-service-token': 'nope', 'x-tenant-id': 'tenant_1' },
      payload: body,
    });

    expect(res.statusCode).toBe(401);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('refuses a call with no tenant header rather than guessing one', async () => {
    uploadFile.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/files/upload',
      headers: { 'x-service-token': TOKEN },
      payload: body,
    });

    expect(res.statusCode).toBe(400);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('refuses an entity type outside the storage allowlist', async () => {
    uploadFile.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/files/upload',
      headers: { 'x-service-token': TOKEN, 'x-tenant-id': 'tenant_1' },
      payload: { ...body, entityType: 'INVOICE' },
    });

    expect(res.statusCode).toBe(422);
    expect(uploadFile).not.toHaveBeenCalled();
  });
});
