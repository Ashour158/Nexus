import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { computeBlindIndex } from '@nexus/security';
import { registerCrmInternalRoutes } from './internal.routes.js';

/**
 * GET /api/v1/internal/contacts/lookup?email=
 *
 * chatbot-service resolves a web visitor to a CRM contact through this route. It
 * used to call the end-user contact list with `Authorization: Bearer
 * ${INTERNAL_SERVICE_TOKEN}`, which is a shared secret, not a JWT: the call was
 * 401'd and the 401 read as "this visitor is not a contact".
 *
 * The contract held here: service token or nothing, tenant from the header and a
 * hard failure without it, and a contact in another tenant answering exactly like
 * an email that does not exist.
 */

const TENANT = 'tenant-alpha';
const OTHER_TENANT = 'tenant-beta';
const CONTACTS = [
  { id: 'contact-1', tenantId: TENANT, email: 'Visitor@Example.com', firstName: 'Vera', lastName: 'Visitor', deletedAt: null },
  { id: 'contact-2', tenantId: OTHER_TENANT, email: 'other@example.com', firstName: 'Otto', lastName: 'Other', deletedAt: null },
];

function makePrisma() {
  const findFirst = vi.fn(async (args: { where: { tenantId: string; emailHash: string } }) => {
    const wanted = args.where.emailHash;
    return (
      CONTACTS.find(
        (c) => c.tenantId === args.where.tenantId && computeBlindIndex(c.email) === wanted && !c.deletedAt
      ) ?? null
    );
  });
  return { contact: { findFirst } };
}

async function buildApp() {
  const app = Fastify();
  const prisma = makePrisma();
  await registerCrmInternalRoutes(app, prisma as never);
  await app.ready();
  return { app, prisma };
}

beforeEach(() => {
  process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret-for-tests';
});

describe('GET /api/v1/internal/contacts/lookup', () => {
  it('rejects a caller without the service token', async () => {
    const { app } = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/internal/contacts/lookup?email=visitor@example.com' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a caller with the wrong service token', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/lookup?email=visitor@example.com',
      headers: { 'x-service-token': 'not-the-secret', 'x-tenant-id': TENANT },
    });
    expect(res.statusCode).toBe(401);
  });

  it('fails hard when the tenant header is missing', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/lookup?email=visitor@example.com',
      headers: { 'x-service-token': 'mesh-secret-for-tests' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MISSING_X_TENANT_ID');
  });

  it('finds the contact for the tenant, case-insensitively', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/lookup?email=visitor@example.com',
      headers: { 'x-service-token': 'mesh-secret-for-tests', 'x-tenant-id': TENANT },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ id: 'contact-1', email: 'Visitor@Example.com' });
  });

  it('answers 404 - not 403, not an empty 200 - for a contact in another tenant', async () => {
    const { app } = await buildApp();
    const crossTenant = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/lookup?email=other@example.com',
      headers: { 'x-service-token': 'mesh-secret-for-tests', 'x-tenant-id': TENANT },
    });
    const absent = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/lookup?email=nobody@example.com',
      headers: { 'x-service-token': 'mesh-secret-for-tests', 'x-tenant-id': TENANT },
    });
    expect(crossTenant.statusCode).toBe(404);
    expect(absent.statusCode).toBe(404);
    // Same status AND same shape, so a caller cannot tell the two apart. The
    // requestId differs per request; everything a caller could branch on must not.
    const shape = (body: { success: boolean; error: Record<string, unknown> }) => ({
      success: body.success,
      code: body.error.code,
      message: body.error.message,
      keys: Object.keys(body.error).sort(),
    });
    expect(shape(crossTenant.json())).toEqual(shape(absent.json()));
  });

  it('rejects a request with no email parameter', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/lookup',
      headers: { 'x-service-token': 'mesh-secret-for-tests', 'x-tenant-id': TENANT },
    });
    expect(res.statusCode).toBe(400);
  });
});
