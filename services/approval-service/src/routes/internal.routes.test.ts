/**
 * The internal approval-request surface finance uses to gate quotes and
 * discounts.
 *
 * Those calls used to go to the end-user routes with the mesh secret as a
 * Bearer, were 401'd, and each caller read the 401 as "no approvals needed" -
 * so the approval gate never ran and the quote or discount went through. The
 * tests hold the contract that replaces it: service token or nothing, tenant
 * from the header, and nothing invented when the caller names no requester.
 */

import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerInternalApprovalRoutes } from './internal.routes.js';

const MESH_TOKEN = 'mesh-secret-for-tests';
const AUTH = { 'x-service-token': MESH_TOKEN, 'x-tenant-id': 'tenant-1' };

interface RecordedCall {
  delegate: string;
  method: string;
  args: Record<string, unknown>;
}

function makePrisma(policy: Record<string, unknown> | null = { id: 'pol-1', tenantId: 'tenant-1', isActive: true, steps: [] }) {
  const calls: RecordedCall[] = [];
  const rows: Record<string, unknown>[] = [];
  const delegate = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async (args: Record<string, unknown>) => {
          calls.push({ delegate: name, method, args: args ?? {} });
          const data = (args as { data?: Record<string, unknown> })?.data ?? {};
          switch (method) {
            case 'findFirst':
              if (name === 'approvalPolicy') return policy;
              return rows[0] ?? null;
            case 'findMany':
              return rows;
            case 'count':
              return rows.length;
            case 'create':
              rows.push({ id: 'req-1', ...data });
              return rows[rows.length - 1];
            case 'update':
              return { id: 'req-1', ...data };
            case 'createMany':
              return { count: 0 };
            default:
              return null;
          }
        },
      }
    );
  const delegates = new Map<string, unknown>();
  const prisma = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop === '$transaction') return async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma);
        if (prop === 'then') return undefined;
        if (!delegates.has(prop)) delegates.set(prop, delegate(prop));
        return delegates.get(prop);
      },
    }
  );
  return { prisma, calls, rows };
}

async function createApp(policy?: Record<string, unknown> | null) {
  process.env.INTERNAL_SERVICE_TOKEN = MESH_TOKEN;
  const world = makePrisma(policy);
  const producer = { publish: vi.fn(async () => undefined) };
  const app = Fastify({ logger: false });
  await registerInternalApprovalRoutes(app, world.prisma as never, producer as never);
  await app.ready();
  return { app, calls: world.calls, rows: world.rows };
}

describe('internal approval-request routes', () => {
  it('refuses a caller without the mesh credential', async () => {
    const { app } = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/internal/approval/requests' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('refuses a Bearer credential', async () => {
    const { app } = await createApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/approval/requests',
      headers: { authorization: `Bearer ${MESH_TOKEN}`, 'x-tenant-id': 'tenant-1' },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('refuses a caller that does not name a tenant', async () => {
    const { app } = await createApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/approval/requests',
      headers: { 'x-service-token': MESH_TOKEN },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('lists the tenant requests it was asked for', async () => {
    const { app, calls } = await createApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/approval/requests?module=quote&recordId=q-1',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    const list = calls.find((call) => call.delegate === 'approvalRequest' && call.method === 'findMany');
    expect(JSON.stringify(list?.args)).toContain('tenant-1');
    expect(JSON.stringify(list?.args)).toContain('q-1');
    await app.close();
  });

  it('lists a request that was created through the same route', async () => {
    // A 200 on the POST is not the outcome that matters: the approver has to be
    // able to see the request afterwards. A created row that no list returns is
    // the phantom approval in a different disguise.
    const { app } = await createApp();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: AUTH,
      payload: { policyId: 'pol-1', module: 'quote', recordId: 'q-1', requestedBy: 'user-1', data: { discountPercent: 30 } },
    });
    expect(created.statusCode).toBe(201);
    const createdId = (created.json() as { data?: { id?: string } }).data?.id;
    expect(createdId).toBeTruthy();

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/approval/requests?module=quote&recordId=q-1',
      headers: AUTH,
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { data?: { data?: Array<{ id: string }> } | Array<{ id: string }> };
    const rows = Array.isArray(body.data) ? body.data : (body.data?.data ?? []);
    expect(rows.map((r) => r.id)).toContain(createdId);
    await app.close();
  });

  it('opens a request on the matching policy', async () => {
    const { app, rows } = await createApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: AUTH,
      payload: { policyId: 'pol-1', module: 'quote', recordId: 'q-1', requestedBy: 'user-7', data: { discountPercent: 25 } },
    });
    expect(res.statusCode).toBe(201);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ module: 'quote', recordId: 'q-1', tenantId: 'tenant-1', requestedBy: 'user-7' });
    await app.close();
  });

  it('says there is no matching policy instead of opening nothing quietly', async () => {
    const { app, rows } = await createApp(null);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/approval/requests',
      headers: AUTH,
      payload: { module: 'quote', recordId: 'q-1' },
    });
    expect(res.statusCode).toBe(404);
    expect(rows).toEqual([]);
    await app.close();
  });
});
