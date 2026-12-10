import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerCrmInternalRoutes } from './internal.routes.js';

/**
 * The internal account read the portal's data page uses.
 *
 * The cross-tenant case is the point of this file: a real account id from another tenant
 * must be the same 404 as an id that does not exist, and the query must carry both id and
 * tenant so the answer cannot depend on RLS being in force.
 */

const TOKEN = 'mesh-token-current';

const ACCOUNTS = [
  { id: 'acc_own', tenantId: 'tenant_1', name: 'Own tenant account' },
  { id: 'acc_other', tenantId: 'tenant_2', name: 'Another tenant account' },
];

const findFirst = vi.fn(
  async (args: { where: { id?: string; tenantId?: string } }): Promise<unknown> =>
    ACCOUNTS.find((a) => a.id === args.where.id && a.tenantId === args.where.tenantId) ?? null
);

let app: FastifyInstance;

beforeAll(async () => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', TOKEN);
  app = Fastify();
  await registerCrmInternalRoutes(app, { account: { findFirst } } as never);
  await app.ready();
});

beforeEach(() => {
  findFirst.mockClear();
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

describe('GET /api/v1/internal/accounts/:id', () => {
  it('returns the account to its own tenant, querying by id and tenant together', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/accounts/acc_own',
      headers: { 'x-service-token': TOKEN, 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, data: { id: 'acc_own', tenantId: 'tenant_1' } });
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'acc_own', tenantId: 'tenant_1' } });
  });

  it("answers 404 for another tenant's real account id, not 200 and not 403", async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/accounts/acc_other',
      headers: { 'x-service-token': TOKEN, 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'acc_other', tenantId: 'tenant_1' } });
  });

  it('answers 404 for an id that does not exist', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/accounts/acc_missing',
      headers: { 'x-service-token': TOKEN, 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(404);
  });

  it('refuses without the service token and reads nothing', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/accounts/acc_own',
      headers: { 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(401);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('refuses without a tenant header rather than defaulting one', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/accounts/acc_own',
      headers: { 'x-service-token': TOKEN },
    });

    expect(res.statusCode).toBe(400);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
