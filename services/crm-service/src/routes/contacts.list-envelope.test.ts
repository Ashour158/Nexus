import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerContactsRoutes } from './contacts.routes.js';

const CONTACT_ROWS = [
  { id: 'contact_0000000000000001', tenantId: 'ten_test', firstName: 'A', lastName: 'One', email: 'a@example.com', createdAt: new Date(), updatedAt: new Date() },
  { id: 'contact_0000000000000002', tenantId: 'ten_test', firstName: 'B', lastName: 'Two', email: 'b@example.com', createdAt: new Date(), updatedAt: new Date() },
];

function mockPrisma() {
  const p: any = {
    lead: { findMany: vi.fn().mockResolvedValue([]) },
    contact: { count: vi.fn().mockResolvedValue(2), findMany: vi.fn().mockResolvedValue(CONTACT_ROWS), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    orgWideDefault: { findFirst: vi.fn().mockResolvedValue(null) },
    sharingRule: { findMany: vi.fn().mockResolvedValue([]) },
    manualShare: { findMany: vi.fn().mockResolvedValue([]) },
    fieldPermission: { findMany: vi.fn().mockResolvedValue([]) },
    sharingConfig: { findFirst: vi.fn().mockResolvedValue(null) },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn().mockResolvedValue(0),
  };
  p.$transaction = vi.fn(async (fn: any) => (typeof fn === 'function' ? fn(p) : Promise.all(fn)));
  return p;
}

describe('GET /api/v1/contacts list envelope', () => {
  it('returns the rows in data.data', async () => {
    const app = Fastify();
    app.addHook('preHandler', async (request) => {
      (request as any).user = { tenantId: 'ten_test', sub: 'usr_test', email: 't@example.com', roles: ['ADMIN'], permissions: ['*'] };
    });
    const producer: any = { publish: vi.fn().mockResolvedValue(undefined) };
    await registerContactsRoutes(app as any, mockPrisma(), producer);
    const invalid = await app.inject({ method: 'GET', url: '/api/v1/contacts/missing-record' });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error).toMatchObject({code:'VALIDATION_ERROR', message:'Invalid contact ID'});
    const res = await app.inject({ method: 'GET', url: '/api/v1/contacts' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // Regression: the envelope must carry the rows, not the resource label.
    expect(Array.isArray(body.data.data)).toBe(true);
    expect(body.data.data).toHaveLength(2);
    expect(body.data.total).toBe(2);
    expect(body.data.data[0]).toMatchObject({ id: CONTACT_ROWS[0].id });
  });
});
