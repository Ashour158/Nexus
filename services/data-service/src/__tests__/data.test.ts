/**
 * The data-service surface, in process.
 *
 * These routes were previously "tested" by a suite that probed
 * http://localhost:3015 and returned early when nothing answered, so it passed
 * on every run without executing an assertion. It also expected the health
 * payload to say `status: 'ok'`, which the real endpoint has never returned.
 *
 * The app here is built from the service's own route registrations on real
 * Fastify, so the routes, their schemas and their permission gates are the
 * production ones. The database is a fake: these tests are about what the
 * service exposes and who may reach it, not about SQL. Token signing and
 * verification are covered end to end in tests/e2e/launch-flow.e2e.test.ts;
 * here the authenticated user is injected so the permission gate itself can be
 * exercised.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkDatabase, PERMISSIONS, registerHealthRoutes } from '@nexus/service-utils';
import { registerAuditRoutes } from '../routes/audit.routes.js';
import { registerExportRoutes } from '../routes/export.routes.js';
import { registerRecycleRoutes } from '../routes/recycle.routes.js';

type User = { tenantId: string; sub: string; permissions: string[] } | undefined;

/**
 * Any Prisma call answers: counts with 0, everything else with an empty list.
 * Enough for the read paths to run and return a real response body.
 */
function fakePrisma(options: { healthy?: boolean } = {}) {
  const model = new Proxy(
    {},
    {
      get: (_target, method) => async () => {
        if (method === 'count') return 0;
        if (method === 'findMany' || method === 'findFirst') return [];
        return null;
      },
    }
  );
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === '$queryRaw') {
          return async () => {
            if (options.healthy === false) throw new Error('connection refused');
            return [{ '?column?': 1 }];
          };
        }
        if (prop === '$transaction') return async (fn: unknown) => fn;
        return model;
      },
    }
  );
}

async function createApp(user: User, options: { healthy?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  const prisma = fakePrisma(options);

  // Stands in for the JWT plugin createService installs.
  app.addHook('preHandler', async (request) => {
    if (user) (request as unknown as { user: User }).user = user;
  });

  registerHealthRoutes(app, 'data-service', [() => checkDatabase(prisma as never)]);
  await registerAuditRoutes(app as never, prisma as never);
  await registerExportRoutes(app as never, prisma as never);
  await registerRecycleRoutes(app as never, prisma as never);
  await app.ready();
  return app;
}

const READER = { tenantId: 'tenant_a', sub: 'user_1', permissions: [PERMISSIONS.DATA.READ] };
const NOBODY = { tenantId: 'tenant_a', sub: 'user_2', permissions: [] as string[] };

const PROTECTED: Array<{ method: 'GET' | 'POST'; url: string }> = [
  { method: 'GET', url: '/api/v1/audit/contact/c1' },
  { method: 'GET', url: '/api/v1/recycle' },
  { method: 'POST', url: '/api/v1/export/contact' },
];

describe('data-service, in process', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  describe('health', () => {
    it('reports healthy when the database answers', async () => {
      app = await createApp(undefined);
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.service).toBe('data-service');
      expect(body.status).toBe('healthy');
      expect(body.checks).toContainEqual(
        expect.objectContaining({ name: 'database', status: 'pass' })
      );
    });

    it('reports 503 when the database is gone, so a broken deploy cannot look healthy', async () => {
      app = await createApp(undefined, { healthy: false });
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(503);
      const body = JSON.parse(res.payload);
      expect(body.status).not.toBe('healthy');
      expect(body.checks).toContainEqual(
        expect.objectContaining({ name: 'database', status: 'fail' })
      );
    });
  });

  describe('permission gates', () => {
    it('is mounted: every protected route exists on the running app', async () => {
      app = await createApp(READER);
      for (const route of PROTECTED) {
        const res = await app.inject({ method: route.method, url: route.url, payload: {} });
        expect(res.statusCode, `${route.method} ${route.url} is not mounted`).not.toBe(404);
      }
    });

    it('answers 401 without a user on every protected route', async () => {
      app = await createApp(undefined);
      for (const route of PROTECTED) {
        const res = await app.inject({ method: route.method, url: route.url, payload: {} });
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(401);
        expect(JSON.parse(res.payload).error.code).toBe('UNAUTHORIZED');
      }
    });

    it('answers 403 to a signed-in user without the permission', async () => {
      app = await createApp(NOBODY);
      for (const route of PROTECTED) {
        const res = await app.inject({ method: route.method, url: route.url, payload: {} });
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(403);
        expect(JSON.parse(res.payload).error.code).toBe('FORBIDDEN');
      }
    });

    it('reaches the handler once the permission is held', async () => {
      app = await createApp(READER);
      const res = await app.inject({ method: 'GET', url: '/api/v1/recycle' });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.success).toBe(true);
      expect(body.data).toMatchObject({ data: [], total: 0, page: 1 });
    });

    it('keeps the destructive recycle routes behind data:admin', async () => {
      app = await createApp(READER);
      const purge = await app.inject({ method: 'DELETE', url: '/api/v1/recycle/purge-expired' });
      expect(purge.statusCode).toBe(403);
      const drop = await app.inject({ method: 'DELETE', url: '/api/v1/recycle/c1' });
      expect(drop.statusCode).toBe(403);
    });
  });
});
