import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createService, globalErrorHandler } from '@nexus/service-utils';
import { registerDealsRoutes } from '../routes/deals.routes.js';
import { uploadToStorage } from '../lib/storage.js';

/**
 * Attachment upload, end to end through the route a user hits.
 *
 * The fetch stub below mirrors the storage service's real surface: there is no
 * /api/v1/objects route on it (its only routes are /api/v1/files/* and, after this
 * change, /api/v1/internal/files/upload), and the internal route wants the mesh token
 * in x-service-token plus the tenant in x-tenant-id. So a caller that posts to
 * /api/v1/objects gets a 404 exactly as it does in the deployed stack, and the
 * production symptom - "Storage upload failed" on every attachment with content -
 * shows up here instead of only in production.
 */

vi.mock('@nexus/cache', () => ({
  getSharedCache: () => ({
    cacheAside: async <T>(_key: string, factory: () => Promise<T>): Promise<T> => factory(),
    invalidatePattern: vi.fn(),
  }),
}));

const JWT_SECRET = '12345678901234567890123456789012';
const MESH_TOKEN = 'mesh-token-current';
const DEAL_ID = 'clx0000000000000000000001';

const prisma = {
  deal: { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) },
  attachment: {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'att_1', ...data })),
  },
};

const producer = { publish: vi.fn().mockResolvedValue(undefined) };

const fetchCalls: Array<{ url: string; init: Record<string, unknown> }> = [];

const fetchStub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  const target = String(url);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  fetchCalls.push({ url: target, init: { headers, body: init?.body } });

  if (!target.endsWith('/api/v1/internal/files/upload')) {
    return new Response(JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (headers['x-service-token'] !== MESH_TOKEN) {
    return new Response(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  }
  const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        storageKey: `${headers['x-tenant-id']}/${payload.entityType}/${payload.entityId}/stored-${payload.filename}`,
        fileId: 'file_1',
        sizeBytes: 3,
      },
    }),
    { status: 201, headers: { 'content-type': 'application/json' } }
  );
});

let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  vi.stubEnv('AUTH_JWKS_URL', '');
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', MESH_TOKEN);
  vi.stubEnv('STORAGE_SERVICE_URL', 'http://storage-service.test');
  vi.stubGlobal('fetch', fetchStub);

  app = await createService({
    name: 'crm-service',
    port: 3001,
    jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'],
  });
  app.setErrorHandler(globalErrorHandler);
  await registerDealsRoutes(app, prisma as never, producer as never);
  await app.ready();

  token = app.jwt.sign({
    sub: 'usr_test',
    tenantId: 'tenant_test',
    email: 'test@example.com',
    roles: ['ADMIN'],
    permissions: ['*'],
  });
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('POST /api/v1/deals/:id/attachments with file content', () => {
  it('stores the file through the storage service and keeps the returned key', async () => {
    fetchCalls.length = 0;
    prisma.attachment.create.mockClear();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/deals/${DEAL_ID}/attachments`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        fileName: 'proposal.pdf',
        fileSize: 3,
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('abc').toString('base64'),
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      success: true,
      data: { storageKey: 'tenant_test/DEAL/' + DEAL_ID + '/stored-proposal.pdf' },
    });
    expect(prisma.attachment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant_test',
          storageKey: 'tenant_test/DEAL/' + DEAL_ID + '/stored-proposal.pdf',
        }),
      })
    );
    expect(fetchCalls.map((c) => c.url)).toEqual(['http://storage-service.test/api/v1/internal/files/upload']);
  });

  it('reports a failed upload instead of inventing a storage key', async () => {
    prisma.attachment.create.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ success: false, error: { code: 'INTERNAL_ERROR' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      )
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/deals/${DEAL_ID}/attachments`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        fileName: 'proposal.pdf',
        fileSize: 3,
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('abc').toString('base64'),
      },
    });

    // A storage service that refuses must not produce a made-up key: the attachment
    // is not recorded at all, and the caller sees the failure. The global error
    // handler masks a 500 body ("An unexpected error occurred"), so the operator-facing
    // evidence is the log line the helper's message produces, checked below.
    expect(res.statusCode).toBe(500);
    expect(prisma.attachment.create).not.toHaveBeenCalled();
    vi.stubGlobal('fetch', fetchStub);
  });

  it('names the failure and the status in the error it throws, so the log is diagnosable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ success: false }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        })
      )
    );

    await expect(
      uploadToStorage({
        fileName: 'proposal.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('abc').toString('base64'),
        tenantId: 'tenant_test',
        entityType: 'DEAL',
        entityId: DEAL_ID,
        uploadedBy: 'usr_test',
      })
    ).rejects.toThrow('Storage upload failed (502)');

    vi.stubGlobal('fetch', fetchStub);
  });
});
