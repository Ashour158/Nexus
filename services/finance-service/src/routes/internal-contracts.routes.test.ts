import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerInternalRevenueRoutes } from './internal-revenue.routes.js';

/**
 * The internal contract read the portal's data page uses. Same cross-tenant rule as the
 * account route: another tenant's real id is a 404, and the query carries id and tenant.
 */

const TOKEN = 'mesh-token-current';

const CONTRACTS = [
  { id: 'con_own', tenantId: 'tenant_1', name: 'Own contract', deletedAt: null },
  { id: 'con_other', tenantId: 'tenant_2', name: 'Other contract', deletedAt: null },
  { id: 'con_deleted', tenantId: 'tenant_1', name: 'Deleted', deletedAt: new Date() },
];

const findFirst = vi.fn(
  async (args: {
    where: { id?: string; tenantId?: string; deletedAt?: null };
  }): Promise<unknown> =>
    CONTRACTS.find(
      (c) =>
        c.id === args.where.id &&
        c.tenantId === args.where.tenantId &&
        (args.where.deletedAt === undefined || c.deletedAt === null)
    ) ?? null
);

let app: FastifyInstance;

beforeAll(async () => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', TOKEN);
  app = Fastify();
  await registerInternalRevenueRoutes(
    app,
    { contract: { findFirst } } as never,
    { publish: vi.fn() } as never
  );
  await app.ready();
});

beforeEach(() => {
  findFirst.mockClear();
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

describe('GET /internal/revenue/contracts/:id', () => {
  it('returns the contract to its own tenant, querying by id and tenant together', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/revenue/contracts/con_own',
      headers: { 'x-service-token': TOKEN, 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, data: { id: 'con_own' } });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'con_own', tenantId: 'tenant_1', deletedAt: null },
    });
  });

  it("answers 404 for another tenant's real contract id", async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/revenue/contracts/con_other',
      headers: { 'x-service-token': TOKEN, 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(404);
  });

  it('answers 404 for a soft-deleted contract', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/revenue/contracts/con_deleted',
      headers: { 'x-service-token': TOKEN, 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(404);
  });

  it('refuses without the service token and reads nothing', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/revenue/contracts/con_own',
      headers: { 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(401);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('refuses without a tenant header rather than defaulting one', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/revenue/contracts/con_own',
      headers: { 'x-service-token': TOKEN },
    });

    // The shared error handler renders a ValidationError as 422; the point is that it
    // refuses and reads nothing, not the status code it picks.
    expect([400, 422]).toContain(res.statusCode);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
