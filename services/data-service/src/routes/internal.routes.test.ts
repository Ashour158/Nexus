// The internal recycle route crm-service needs, and the credential it must refuse.
//
// Unpatched failure text (this route does not exist on the old code, so the
// callers' POST lands on the user route and is 401'd):
//   "expected 401 to be 201"  /  "expected undefined to be defined"
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerInternalDataRoutes } from './internal.routes.js';

type Created = {
  tenantId: string;
  module: string;
  recordId: string;
  recordSnapshot: Record<string, unknown>;
  deletedBy: string;
  expiresAt: Date;
};

let created: Created[] = [];
let app: FastifyInstance;

const prismaStub = {
  recycleBinItem: {
    create: async ({ data }: { data: Created }) => {
      created.push(data);
      return { id: 'bin-1', deletedAt: new Date(), ...data };
    },
  },
} as never;

beforeEach(async () => {
  created = [];
  process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
  app = Fastify();
  await registerInternalDataRoutes(app, prismaStub);
  await app.ready();
});

afterEach(async () => {
  delete process.env.INTERNAL_SERVICE_TOKEN;
  await app.close();
});

const body = {
  module: 'accounts',
  recordId: 'acct-1',
  recordSnapshot: { id: 'acct-1', name: 'Nova Retail' },
  deletedBy: 'user-1',
};

describe('POST /api/v1/internal/recycle', () => {
  it('files the bin row under the tenant in the header', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/recycle',
      headers: { 'x-service-token': 'mesh-secret', 'x-tenant-id': 'tenant-a' },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    expect(created).toHaveLength(1);
    // The header, not the body: a bin row under the wrong tenant is a record the
    // right tenant can never recover.
    expect(created[0].tenantId).toBe('tenant-a');
    expect(created[0].recordId).toBe('acct-1');
    expect(created[0].module).toBe('accounts');
  });

  it('takes the tenant from the header even when the body claims another', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/recycle',
      headers: { 'x-service-token': 'mesh-secret', 'x-tenant-id': 'tenant-a' },
      payload: { ...body, tenantId: 'tenant-b' },
    });
    expect(res.statusCode).toBe(201);
    expect(created[0].tenantId).toBe('tenant-a');
  });

  it('refuses a Bearer credential, which is what the old callers sent', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/recycle',
      headers: { authorization: 'Bearer mesh-secret', 'x-tenant-id': 'tenant-a' },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    expect(created).toHaveLength(0);
  });

  it('fails closed when no service token is configured', async () => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/recycle',
      headers: { 'x-service-token': 'anything', 'x-tenant-id': 'tenant-a' },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    expect(created).toHaveLength(0);
  });

  it('requires the tenant header', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/recycle',
      headers: { 'x-service-token': 'mesh-secret' },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
    expect(created).toHaveLength(0);
  });
});
