/**
 * Route-level proof for environments and promotion.
 *
 * The service tests prove the workflow; these prove the routes are actually
 * registered, that they are permission-checked, that a request reaches the
 * service through the route, and that bad input and refusals come back as 4xx
 * with a reason instead of a 500.
 *
 * Auth is stubbed at the edge (a hook that fills request.user from headers), the
 * way the real service fills it from the JWT. Needs METADATA_DATABASE_URL; skips
 * without it so a database-less CI job does not pretend to have tested this.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { createMetadataPrisma } from '../prisma.js';
import { usageGuard, enterTenantScope, runInTenantScope } from '@nexus/service-utils';
import { registerEnvironmentsRoutes } from './environments.routes.js';
import { registerPromotionsRoutes } from './promotions.routes.js';
import type { PromotionPrisma } from '../services/promotion.service.js';

const hasDb = Boolean(process.env.METADATA_DATABASE_URL);
const suite = hasDb ? describe : describe.skip;

let prisma: ReturnType<typeof createMetadataPrisma>;
let app: FastifyInstance;
let tenantId: string;

const READ = 'settings:read';
const WRITE = 'settings:read,settings:update';

// Prisma queries execute when awaited, not when built, so the await has to
// happen inside the tenant scope: every callback here is async for that reason.
function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runInTenantScope({ tenantId }, fn);
}

async function buildApp(db: unknown): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  instance.decorateRequest('user', null, []);
  instance.addHook('onRequest', async (request) => {
    const sub = request.headers['x-test-user'];
    if (!sub) return; // no user at all → the permission gate must refuse
    (request as unknown as { user: unknown }).user = {
      sub: String(sub),
      tenantId,
      permissions: String(request.headers['x-test-permissions'] ?? '')
        .split(',')
        .filter(Boolean),
    };
    // Production seeds the Prisma tenant context from the request (index.ts
    // bridges requestContext into the tenant scope in a preHandler hook). This stands in
    // for that, so the routes hit a client that behaves like the deployed one.
    enterTenantScope({ tenantId });
  });
  await registerEnvironmentsRoutes(instance, db as never);
  await registerPromotionsRoutes(instance, db as never);
  await instance.ready();
  return instance;
}

interface InjectOptions {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  payload?: Record<string, unknown> | string;
}

/** Inject inside the tenant context the routes' Prisma extension needs. */
function call(opts: InjectOptions): Promise<LightMyRequestResponse> {
  return asTenant(
    () =>
      new Promise<LightMyRequestResponse>((resolve, reject) => {
        app.inject(opts, (err, res) => (err ? reject(err) : resolve(res as LightMyRequestResponse)));
      })
  );
}

beforeAll(async () => {
  vi.spyOn(usageGuard, 'check').mockResolvedValue({ allowed: true, limit: 1, used: 1, replay: false, warning: false });
  if (!hasDb) return;
  prisma = createMetadataPrisma();
  tenantId = `test-routes-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  app = await buildApp(prisma as unknown as PromotionPrisma);
});

afterAll(async () => {
  if (!hasDb) return;
  await asTenant(async () => {
    await prisma.metadataChange.deleteMany({ where: { tenantId } });
    await prisma.metadataPromotion.deleteMany({ where: { tenantId } });
    await prisma.customFieldDefinition.deleteMany({ where: { tenantId } });
    await prisma.environment.deleteMany({ where: { tenantId } });
  });
  await app.close();
  await prisma.$disconnect();
});

const field = {
  entityType: 'contact',
  name: 'Route tier',
  apiKey: 'routeTier',
  fieldType: 'text',
  options: [],
  required: false,
  showOnCard: false,
  position: 0,
  isActive: true,
};

suite('environment and promotion routes', () => {
  it('refuses a caller with no identity', async () => {
    const res = await call({ method: 'GET', url: '/promotions' });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).error.code).toBe('UNAUTHORIZED');
  });

  it('refuses a caller without settings:update on the write routes', async () => {
    const res = await call({
      method: 'POST',
      url: '/promotions',
      headers: { 'x-test-user': 'user-reader', 'x-test-permissions': READ },
      payload: { source: 'sandbox' },
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.message).toContain('settings:update');
  });

  it('lists the tenant environments through the route', async () => {
    const res = await call({
      method: 'GET',
      url: '/environments',
      headers: { 'x-test-user': 'user-reader', 'x-test-permissions': READ },
    });
    expect(res.statusCode).toBe(200);
    const names = JSON.parse(res.body).data.map((e: { name: string }) => e.name).sort();
    expect(names).toContain('production');
    expect(names).toContain('sandbox');
  });

  it('refuses a metadata change staged directly in production', async () => {
    const res = await call({
      method: 'POST',
      url: '/environments/production/changes',
      headers: { 'x-test-user': 'user-author', 'x-test-permissions': WRITE },
      payload: { objectType: 'customField', operation: 'create', after: field },
    });
    expect(res.statusCode).toBe(409);
    // Thrown NexusErrors carry their code; Fastify renders it on the error body.
    const body = JSON.parse(res.body);
    expect(body.code).toBe('PROMOTION_REFUSED');
    expect(body.message).toContain('production metadata changes only through a reviewed promotion');
  });

  it('refuses a malformed body with 422, not a 500', async () => {
    const res = await call({
      method: 'POST',
      url: '/environments/sandbox/changes',
      headers: { 'x-test-user': 'user-author', 'x-test-permissions': WRITE },
      payload: { objectType: 'not-an-object', operation: 'create' },
    });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).code).toBe('VALIDATION_ERROR');
  });

  it('carries a sandbox change through request, approval and apply', async () => {
    // 1. stage in sandbox
    const staged = await call({
      method: 'POST',
      url: '/environments/sandbox/changes',
      headers: { 'x-test-user': 'user-author', 'x-test-permissions': WRITE },
      payload: { objectType: 'customField', operation: 'create', after: field },
    });
    expect(staged.statusCode).toBe(201);

    // 2. request the promotion: the service is reached and stores a diff
    const requested = await call({
      method: 'POST',
      url: '/promotions',
      headers: { 'x-test-user': 'user-author', 'x-test-permissions': WRITE },
      payload: { source: 'sandbox' },
    });
    expect(requested.statusCode).toBe(201);
    const promotion = JSON.parse(requested.body).data;
    expect(promotion.status).toBe('requested');
    expect(promotion.requestedBy).toBe('user-author');
    expect(promotion.diff[0].objectKey).toBe('contact.routeTier');

    const stored = await asTenant(async () => prisma.metadataPromotion.findFirst({ where: { tenantId, id: promotion.id } }));
    expect(stored).not.toBeNull();

    // 3. the requester cannot approve it, and the refusal is a 409 with a reason
    const selfApprove = await call({
      method: 'POST',
      url: `/promotions/${promotion.id}/approve`,
      headers: { 'x-test-user': 'user-author', 'x-test-permissions': WRITE },
    });
    expect(selfApprove.statusCode).toBe(409);
    expect(JSON.parse(selfApprove.body).code).toBe('PROMOTION_REFUSED');
    expect(JSON.parse(selfApprove.body).message).toContain('cannot approve their own promotion');

    // 4. a second person approves
    const approved = await call({
      method: 'POST',
      url: `/promotions/${promotion.id}/approve`,
      headers: { 'x-test-user': 'user-reviewer', 'x-test-permissions': WRITE },
    });
    expect(approved.statusCode).toBe(200);
    expect(JSON.parse(approved.body).data.approvedBy).toBe('user-reviewer');

    // 5. the reviewer reads the diff before applying
    const diff = await call({
      method: 'GET',
      url: `/promotions/${promotion.id}/diff`,
      headers: { 'x-test-user': 'user-reviewer', 'x-test-permissions': READ },
    });
    expect(diff.statusCode).toBe(200);
    const diffBody = JSON.parse(diff.body).data;
    expect(diffBody.reviewed[0].objectKey).toBe('contact.routeTier');
    expect(diffBody.current[0].objectKey).toBe('contact.routeTier');

    // 6. apply, then read it back from production
    const applied = await call({
      method: 'POST',
      url: `/promotions/${promotion.id}/apply`,
      headers: { 'x-test-user': 'user-reviewer', 'x-test-permissions': WRITE },
    });
    expect(applied.statusCode).toBe(200);
    expect(JSON.parse(applied.body).data.status).toBe('applied');
    const inProduction = await asTenant(async () =>
      prisma.customFieldDefinition.findFirst({ where: { tenantId, entityType: 'contact', apiKey: 'routeTier' } })
    );
    expect(inProduction?.name).toBe('Route tier');
  });

  it('refuses to apply a promotion that was never approved', async () => {
    const staged = await call({
      method: 'POST',
      url: '/environments/sandbox/changes',
      headers: { 'x-test-user': 'user-author', 'x-test-permissions': WRITE },
      payload: { objectType: 'customField', operation: 'update', after: { ...field, name: 'Route tier v2' } },
    });
    expect(staged.statusCode).toBe(201);
    const requested = await call({
      method: 'POST',
      url: '/promotions',
      headers: { 'x-test-user': 'user-author', 'x-test-permissions': WRITE },
      payload: { source: 'sandbox' },
    });
    expect(requested.statusCode).toBe(201);
    const id = JSON.parse(requested.body).data.id;

    const applied = await call({
      method: 'POST',
      url: `/promotions/${id}/apply`,
      headers: { 'x-test-user': 'user-reviewer', 'x-test-permissions': WRITE },
    });
    expect(applied.statusCode).toBe(409);
    expect(JSON.parse(applied.body).message).toContain('only an approved promotion can be applied');
  });

  it('returns 404 for a promotion that does not exist', async () => {
    const res = await call({
      method: 'GET',
      url: '/promotions/does-not-exist',
      headers: { 'x-test-user': 'user-reader', 'x-test-permissions': READ },
    });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).code).toBe('NOT_FOUND');
  });
});
