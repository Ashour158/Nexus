import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createService, globalErrorHandler } from '@nexus/service-utils';
import { registerInternalApprovalRoutes } from '../routes/internal-approval.routes.js';
import { registerRequestsRoutes } from '../routes/requests.routes.js';
import { createMemoryApprovalPrisma } from './support/memory-approval-prisma.js';

/**
 * The internal approval routes exist because finance-service and workflow-service
 * used to open approval requests with `Authorization: Bearer
 * ${INTERNAL_SERVICE_TOKEN}` against the end-user route. That is a shared secret,
 * not a JWT, so the request was answered 401 and the caller read it as "no
 * approval exists" — a discounted quote waited for an approver nobody ever told.
 *
 * These tests hold the contract that replaced it:
 *   - the internal route authenticates with x-service-token, and fails closed
 *     when the token is missing or wrong;
 *   - it takes the tenant from x-tenant-id, never from the body;
 *   - the requester is the explicit `requestedBy` field, not a header;
 *   - and the request it creates is visible to an approver through the ordinary
 *     end-user list route, which is the user-visible outcome that was broken.
 */

// Quiet the shared bootstrap: no audit producer, no log noise in test output.
process.env.AUDIT_TRAIL = 'off';
process.env.LOG_LEVEL = 'silent';
process.env.KAFKAJS_NO_PARTITIONER_WARNING = '1';

const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
const TENANT = 'tenant-alpha';
const OTHER_TENANT = 'tenant-beta';
const SERVICE_TOKEN = 'mesh-secret-for-tests';

const POLICY = {
  id: 'policy_discount',
  tenantId: TENANT,
  name: 'Quote discounts',
  module: 'quote',
  conditions: {},
  // A concrete approver, so creation does not depend on the role/manager lookup.
  steps: [{ order: 0, approverType: 'USER', approverId: 'user-approver' }],
  isActive: true,
  createdAt: new Date('2026-01-01T00:00:00Z'),
};

async function buildApp() {
  const { prisma, store } = createMemoryApprovalPrisma({ policies: [POLICY] });
  const producer = { publish: vi.fn(async () => undefined) };

  const app: FastifyInstance = await createService({
    name: 'approval-service-test',
    port: 0,
    jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'],
  });
  app.setErrorHandler(globalErrorHandler);

  await registerRequestsRoutes(app, prisma, producer as never);
  await registerInternalApprovalRoutes(app, prisma, producer as never);
  await app.ready();

  return { app, store, producer };
}

function approverToken(app: FastifyInstance): string {
  const jwt = (app as unknown as { jwt: { sign: (p: Record<string, unknown>) => string } }).jwt;
  return jwt.sign({
    sub: 'user-approver',
    tenantId: TENANT,
    email: 'approver@example.com',
    roles: ['SALES_MANAGER'],
    permissions: ['settings:read', 'settings:update'],
  });
}

const internalHeaders = (tenant = TENANT) => ({
  'x-service-token': SERVICE_TOKEN,
  'x-tenant-id': tenant,
});

beforeEach(() => {
  process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
  // Approver resolution does network I/O for ROLE/MANAGER steps; keep it offline.
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.INTERNAL_SERVICE_TOKEN;
});

describe('internal approval routes', () => {
  it('creates a request that an approver can then list for that quote', async () => {
    const { app, store } = await buildApp();

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: internalHeaders(),
      payload: {
        module: 'quote',
        recordId: 'quote_1',
        requestedBy: 'user-rep',
        data: { discountPercent: 32, reason: 'DISCOUNT_THRESHOLD' },
      },
    });

    expect(created.statusCode).toBe(201);
    const body = created.json() as { success: boolean; data: { id: string } };
    expect(body.success).toBe(true);
    expect(body.data.id).toBeTruthy();

    // The row exists, is bound to the tenant from the header, and records the
    // requester the caller named.
    const row = store.requests.find((r) => r.id === body.data.id);
    expect(row).toMatchObject({
      tenantId: TENANT,
      module: 'quote',
      recordId: 'quote_1',
      requestedBy: 'user-rep',
      status: 'PENDING',
    });

    // The user-visible outcome: an approver opens their approvals list and sees
    // the discount waiting for them.
    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/approval/requests?module=quote&recordId=quote_1',
      headers: { authorization: `Bearer ${approverToken(app)}` },
    });
    expect(listed.statusCode).toBe(200);
    const listBody = listed.json() as { data: { data: Array<{ id: string; status: string }>; total: number } };
    expect(listBody.data.total).toBe(1);
    expect(listBody.data.data[0]).toMatchObject({ id: body.data.id, status: 'PENDING' });

    await app.close();
  });

  it('rejects a request with no service token, and does not create anything', async () => {
    const { app, store } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: { 'x-tenant-id': TENANT },
      payload: { module: 'quote', recordId: 'quote_1', requestedBy: 'user-rep', data: {} },
    });

    expect(res.statusCode).toBe(401);
    expect(store.requests).toHaveLength(0);
    await app.close();
  });

  it('rejects a wrong service token', async () => {
    const { app, store } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: { 'x-service-token': 'not-the-token', 'x-tenant-id': TENANT },
      payload: { module: 'quote', recordId: 'quote_1', requestedBy: 'user-rep', data: {} },
    });

    expect(res.statusCode).toBe(401);
    expect(store.requests).toHaveLength(0);
    await app.close();
  });

  it('fails closed when the service has no token configured at all', async () => {
    const { app, store } = await buildApp();
    delete process.env.INTERNAL_SERVICE_TOKEN;

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: internalHeaders(),
      payload: { module: 'quote', recordId: 'quote_1', requestedBy: 'user-rep', data: {} },
    });

    // The shared bootstrap also stops bypassing the JWT gate, so this arrives as
    // an unauthenticated request rather than a handler-level rejection.
    expect(res.statusCode).toBe(401);
    expect(store.requests).toHaveLength(0);
    await app.close();
  });

  it('requires x-tenant-id and never takes the tenant from the body', async () => {
    const { app, store } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: { 'x-service-token': SERVICE_TOKEN },
      payload: {
        tenantId: TENANT,
        module: 'quote',
        recordId: 'quote_1',
        requestedBy: 'user-rep',
        data: {},
      },
    });

    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { code: string } }).error.code).toBe('MISSING_X_TENANT_ID');
    expect(store.requests).toHaveLength(0);
    await app.close();
  });

  it('requires an explicit requestedBy instead of inferring an actor', async () => {
    const { app, store } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: { ...internalHeaders(), 'x-user-id': 'user-someone-else' },
      payload: { module: 'quote', recordId: 'quote_1', data: {} },
    });

    expect(res.statusCode).toBe(422);
    expect(store.requests).toHaveLength(0);
    await app.close();
  });

  it('keeps one tenant out of another tenant list', async () => {
    const { app } = await buildApp();

    await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: internalHeaders(OTHER_TENANT),
      payload: { module: 'quote', recordId: 'quote_9', requestedBy: 'user-other', data: {} },
    });

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/approval/requests?module=quote',
      headers: { authorization: `Bearer ${approverToken(app)}` },
    });

    expect((listed.json() as { data: { total: number } }).data.total).toBe(0);
    await app.close();
  });

  it('answers 404 when no policy matches the module', async () => {
    const { app, store } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: internalHeaders(),
      payload: { module: 'contract', recordId: 'contract_1', requestedBy: 'user-rep', data: {} },
    });

    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: { code: string } }).error.code).toBe('NO_MATCHING_POLICY');
    expect(store.requests).toHaveLength(0);
    await app.close();
  });
});
