/**
 * The internal upload surface: the token authenticates the CALLER, and the
 * header names the TENANT. Both have to happen before the work.
 *
 * The defect these hold: the handler verified the token, read x-tenant-id, and
 * then called files.uploadFile with no tenant in scope. storage-service's client
 * is the tenant-scoped one, so every service upload answered 500 "ran with no
 * tenant in scope" - a working route that had never worked.
 */
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { currentTenantScope } from '@nexus/service-utils';
import { registerInternalFilesRoutes } from '../internal-files.routes.js';

process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret-for-tests';
const AUTH = { 'x-service-token': 'mesh-secret-for-tests', 'x-tenant-id': 'tenant-1' };
const PAYLOAD = {
  entityType: 'DEAL' as const,
  entityId: 'deal-1',
  filename: 'quote.pdf',
  mimeType: 'application/pdf',
  uploadedBy: 'user-1',
  contentBase64: Buffer.from('bytes').toString('base64'),
};

async function harness() {
  const seen: Array<string | undefined> = [];
  const files = {
    uploadFile: async () => {
      seen.push(currentTenantScope()?.tenantId);
      return { id: 'file-1' };
    },
  } as any;
  const app = Fastify();
  await registerInternalFilesRoutes(app, files);
  return { app, seen };
}

describe('internal files upload binds the tenant', () => {
  it('runs the upload inside the tenant the caller named', async () => {
    const { app, seen } = await harness();
    const res = await app.inject({ method: 'POST', url: '/api/v1/internal/files/upload', headers: AUTH, payload: PAYLOAD });

    expect(res.statusCode).toBe(201);
    expect(seen).toEqual(['tenant-1']);
  });

  it('does not reach the upload at all without the service token', async () => {
    const { app, seen } = await harness();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/files/upload',
      headers: { 'x-tenant-id': 'tenant-1' },
      payload: PAYLOAD,
    });

    expect(res.statusCode).toBe(401);
    expect(seen).toEqual([]);
  });
});
