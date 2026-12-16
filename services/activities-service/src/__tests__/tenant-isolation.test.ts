/**
 * activities-service under RLS, as the non-owner role.
 *
 * WHAT THIS PROVES, AND IN WHAT ORDER
 *   1. BEFORE: the wiring the service ships today - a raw client plus an
 *      AsyncLocalStorage tenantId, no database session binding - returns ZERO
 *      rows for a tenant that owns rows, once the policies are installed. That
 *      is measured here against a real database, not asserted from reading the
 *      code, and it is the state every service is in until it adopts the scoped
 *      client.
 *   2. AFTER: the same routes registered with createTenantScopedClient return
 *      tenant A's row, never tenant B's, and a write made as A lands in A.
 *   3. The scoped client REFUSES to query with no tenant in scope rather than
 *      returning nothing or everything.
 *
 * The routes are driven over real HTTP (listen + fetch), not app.inject: the
 * preHandler that binds the tenant runs in the real request lifecycle, and
 * in-process injection is exactly where a hook-ordering bug hides.
 *
 * Requires two URLs, both pointing at the same database built from this
 * service's migrations with scripts/db/apply-rls.sh --posture policies:
 *   ACTIVITIES_TEST_ISOLATION_DATABASE_URL       owner (seeds rows, sees all)
 *   ACTIVITIES_TEST_ISOLATION_APP_DATABASE_URL   nexus_app (RLS applies)
 * With either unset the suite skips, so it never passes for the wrong reason.
 */

import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createService,
  createTenantScopedClient,
  enterTenantScope,
  globalErrorHandler,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/activities-client/index.js';
import { registerActivitiesRoutes } from '../routes/activities.routes.js';

const OWNER_URL = process.env.ACTIVITIES_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.ACTIVITIES_TEST_ISOLATION_APP_DATABASE_URL ?? '';
const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';

const describeWithDb = OWNER_URL && APP_URL ? describe : describe.skip;

const producer = {
  publish: async () => ({ ok: true }),
  connect: async () => {},
  disconnect: async () => {},
};

type App = Awaited<ReturnType<typeof createService>>;

/** Build an app the way src/index.ts builds it today: raw client, ALS only. */
async function buildAppWithRawClient(client: PrismaClient, port = 0): Promise<App> {
  const app = await createService({
    name: 'activities-rls-before',
    port,
    jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'],
  });
  app.setErrorHandler(globalErrorHandler);
  await registerActivitiesRoutes(app, client as never, producer as never);
  await app.listen({ port, host: '127.0.0.1' });
  return app;
}

/** Build an app the way this patch wires it: scoped client + session binding. */
async function buildAppWithScopedClient(client: PrismaClient, port = 0): Promise<App> {
  const app = await createService({
    name: 'activities-rls-after',
    port,
    jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'],
  });
  app.setErrorHandler(globalErrorHandler);
  const scoped = createTenantScopedClient(client);
  app.addHook('preHandler', async (request) => {
    const user = (request as unknown as { user?: { tenantId?: string; sub?: string } }).user;
    if (user?.tenantId) enterTenantScope({ tenantId: user.tenantId, userId: user.sub });
  });
  await registerActivitiesRoutes(app, scoped as never, producer as never);
  await app.listen({ port, host: '127.0.0.1' });
  return app;
}

function baseUrl(app: App): string {
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no listening address');
  return `http://127.0.0.1:${addr.port}`;
}

function tokenFor(app: App, tenantId: string): string {
  const jwt = (app as unknown as { jwt: { sign: (p: object) => string } }).jwt;
  return jwt.sign({
    sub: `user-${tenantId}`,
    tenantId,
    email: 'agent@example.com',
    roles: ['ADMIN'],
    permissions: ['activities:read', 'activities:create', 'activities:update', 'activities:delete'],
  });
}

const listActivities = async (app: App, tenantId: string) => {
  const res = await fetch(`${baseUrl(app)}/api/v1/activities`, {
    headers: { authorization: `Bearer ${tokenFor(app, tenantId)}` },
  });
  return { status: res.status, body: (await res.json()) as any };
};

const createActivity = async (app: App, tenantId: string, subject: string) => {
  const res = await fetch(`${baseUrl(app)}/api/v1/activities`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokenFor(app, tenantId)}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'TASK',
      subject,
      ownerId: 'clx0000000000000000000001',
      dealId: 'clx0000000000000000000002',
    }),
  });
  return { status: res.status, body: (await res.json()) as any };
};

/**
 * Static guard on the shipped wiring, no database required.
 *
 * The behavioural cases above build their own apps, so they prove the
 * MECHANISM (scoped client + tenant scope) and would still pass if
 * src/index.ts reverted to the raw client. This block is what fails when the
 * four wiring lines are removed. It is a guard, not a behavioural proof: it
 * reads the file, it does not run it.
 */
describe('src/index.ts wiring (static guard)', () => {
  it('hands the scoped client to every route group and seeds the tenant scope', async () => {
    const src = await readFile(new URL('../index.ts', import.meta.url), 'utf8');
    const prismaSrc = await readFile(new URL('../prisma.ts', import.meta.url), 'utf8');

    // The scoped client is built in prisma.ts and is what createActivitiesPrisma()
    // returns, so index.ts takes it as `prisma` instead of wrapping it a second time.
    expect(prismaSrc).toMatch(/createTenantScopedClient\(/);
    expect(src).not.toMatch(/createTenantScopedClient\(/);
    expect(src).toMatch(/enterTenantScope\(\{/);
    for (const register of ['registerActivitiesRoutes', 'registerTasksRoutes', 'registerMeetingsRoutes']) {
      expect(src).toMatch(new RegExp(`${register}\\(app,\\s*prisma`));
      // The raw client must never be handed to a route group again.
      expect(src).not.toMatch(new RegExp(`${register}\\(app,\\s*rawPrisma`));
    }
  });
});

describeWithDb('activities-service under RLS', () => {
  let owner: PrismaClient;
  let appClient: PrismaClient;
  let beforeApp: App;
  let afterApp: App;

  beforeAll(async () => {
    process.env.AUDIT_TRAIL = 'off';
    process.env.LOG_LEVEL = 'silent';
    process.env.NEXUS_TENANT_ENFORCEMENT = 'off';
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });
    beforeApp = await buildAppWithRawClient(appClient);
    afterApp = await buildAppWithScopedClient(appClient);
  });

  afterAll(async () => {
    await beforeApp?.close();
    await afterApp?.close();
    await appClient?.$disconnect();
    await owner?.$disconnect();
  });

  beforeEach(async () => {
    const [{ names }] = await owner.$queryRawUnsafe<{ names: string | null }[]>(
      `SELECT string_agg(format('%I', tablename), ', ') AS names
         FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename NOT IN ('_prisma_migrations')`
    );
    if (names) await owner.$executeRawUnsafe(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
    for (const [id, tenantId] of [['act_a', 'tenant-a'], ['act_b', 'tenant-b']] as const) {
      await owner.activity.create({
        data: {
          id,
          tenantId,
          ownerId: `owner-${tenantId}`,
          type: 'TASK',
          subject: `${tenantId} activity`,
        },
      });
    }
  });

  it('BEFORE: the shipped wiring reads zero rows for a tenant that owns rows', async () => {
    const seen = await owner.activity.count();
    expect(seen).toBe(2);

    const res = await listActivities(beforeApp, 'tenant-a');
    expect(res.status).toBe(200);
    // The defect, measured: the tenant owns a row and the policy hides it, because
    // nothing set app.current_tenant_id on this connection.
    expect(res.body.data.data).toHaveLength(0);
  });

  it('AFTER: tenant A sees its own activity and never tenant B\'s', async () => {
    const res = await listActivities(afterApp, 'tenant-a');
    expect(res.status).toBe(200);
    const items = res.body.data.data as Array<{ id: string; tenantId: string }>;
    expect(items.map((i) => i.id)).toEqual(['act_a']);
    expect(items.every((i) => i.tenantId === 'tenant-a')).toBe(true);

    const other = await listActivities(afterApp, 'tenant-b');
    expect((other.body.data.data as Array<{ id: string }>).map((i) => i.id)).toEqual(['act_b']);
  });

  it('AFTER: a write made as tenant A lands in tenant A and stays invisible to B', async () => {
    const created = await createActivity(afterApp, 'tenant-a', 'created under A');
    expect(created.status).toBe(201);

    const rows = await owner.activity.findMany({ where: { subject: 'created under A' } });
    expect(rows).toHaveLength(1);
    expect(rows[0].tenantId).toBe('tenant-a');

    const asB = await listActivities(afterApp, 'tenant-b');
    expect((asB.body.data.data as Array<{ id: string }>).map((i) => i.id)).toEqual(['act_b']);
  });

  it('AFTER: a cross-tenant write is rejected by the policy, not silently dropped', async () => {
    const scoped = createTenantScopedClient(appClient);
    await expect(
      (async () => {
        enterTenantScope({ tenantId: 'tenant-a' });
        return (scoped as any).activity.create({
          data: {
            id: 'act_forged',
            tenantId: 'tenant-b',
            ownerId: 'x',
            type: 'TASK',
            subject: 'forged',
          },
        });
      })()
    ).rejects.toThrow();

    const forged = await owner.activity.findMany({ where: { id: 'act_forged' } });
    expect(forged).toHaveLength(0);
  });

  it('AFTER: the scoped client refuses to query with no tenant in scope', async () => {
    const scoped = createTenantScopedClient(appClient);
    await expect((scoped as any).activity.count()).rejects.toThrow(/no tenant in scope/);
  });
});
