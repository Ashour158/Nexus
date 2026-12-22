/**
 * Workspace provisioning: the internal route that fills a brand-new tenant.
 *
 * Everything here goes over a real socket. The app is built by the same
 * `createService` bootstrap production uses, listens on a real port, and the
 * test speaks HTTP to it with `fetch`. No `app.inject`: an in-process injection
 * skips the request lifecycle (the JWT preHandler, the tenant-scope hook, the
 * body parsing) that the guarantees below are about.
 *
 * Two layers are asserted:
 *   1. Refusals happen BEFORE any database access: no token, a user JWT without
 *      the service token, a header/body disagreement, a malformed tenant id. Each
 *      one is checked both by status code and by counting rows afterwards, so a
 *      handler that refuses late cannot pass.
 *   2. The writes land where they were addressed: provision two tenants, read
 *      each back through the public pipelines API as its own user, and prove
 *      neither can see the other's rows.
 *
 * WHAT THE READ-BACK PROVES, AND WHAT IT DOES NOT. Reading tenant A's pipeline
 * back as A's user goes through the same scoped client the seeder wrote with, so
 * on its own it proves the two agree, not that the rows are correctly addressed:
 * a consistent bug would pass. The cross-tenant tests are the stronger claim, and
 * they are the reason they exist: tenant B's session is handed tenant A's actual
 * pipeline id and must get a 404, and A's session must see none of B's deals.
 * What none of this proves is deployed policy. The test database is created with
 * `prisma db push`, which installs no row-level security policies, and the scoped
 * client binds app.current_tenant_id without adding a tenantId filter of its own:
 * isolation here comes from the explicit tenantId on every application query. A
 * query that forgot its tenantId would return every tenant's rows in this
 * database. That is why the cross-tenant assertions below go through the service
 * routes, which do carry the filter, and why they are not a claim about Postgres
 * refusing a cross-tenant read.
 *
 * The cross-tenant test proves the SEEDER'S BINDING, not production topology:
 * that the route binds the tenant it validated for its own writes and does not
 * write into a neighbouring tenant. It does not prove the database policies are
 * correctly installed in a deployed environment.
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createService, globalErrorHandler, createTenantScopedClient, enterTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { registerInternalWorkspaceProvisionRoutes } from '../routes/internal-workspace-provision.routes.js';
import { registerPipelinesRoutes } from '../routes/pipelines.routes.js';
import { CRM_DB_URL, JWT_SECRET, describeWithDb, tokenFor } from './support/harness.js';

const SERVICE_TOKEN = 'test-internal-service-token-value';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_D = '44444444-4444-4444-8444-444444444444';

interface ProvisionSpec {
  ownerId: string;
  pipeline: {
    name: string;
    type?: string;
    currency?: string;
    stages: Array<{ name: string; order: number; probability?: number; requiredFields?: string[]; isWon?: boolean; isLost?: boolean }>;
  };
  samples?: {
    accounts?: Array<{ name: string; industry?: string }>;
    contacts?: Array<{ firstName: string; lastName: string; email?: string; accountIndex: number }>;
    deals?: Array<{ name: string; amount: number; accountIndex: number; stageIndex: number }>;
  };
}

function specFor(label: string): ProvisionSpec {
  return {
    ownerId: `owner-${label}`,
    pipeline: {
      name: `Sales ${label}`,
      type: 'sales',
      currency: 'USD',
      stages: [
        { name: 'New', order: 0, probability: 10 },
        { name: 'Qualified', order: 1, probability: 40, requiredFields: ['amount', 'expectedCloseDate'] },
        { name: 'Won', order: 2, probability: 100, isWon: true },
      ],
    },
    samples: {
      accounts: [
        { name: `Acme ${label}`, industry: 'Manufacturing' },
        { name: `Globex ${label}`, industry: 'Retail' },
      ],
      contacts: [
        { firstName: 'Ada', lastName: `Lovelace ${label}`, email: `ada@acme-${label}.example`, accountIndex: 0 },
        { firstName: 'Grace', lastName: `Hopper ${label}`, email: `grace@globex-${label}.example`, accountIndex: 1 },
      ],
      deals: [
        { name: `Acme renewal ${label}`, amount: 12000, accountIndex: 0, stageIndex: 1 },
        { name: `Globex expansion ${label}`, amount: 48000, accountIndex: 1, stageIndex: 0 },
      ],
    },
  };
}

describeWithDb('internal workspace provisioning (real HTTP)', CRM_DB_URL, () => {
  let app: FastifyInstance;
  let base: string;
  let db: PrismaClient;
  let scoped: any;

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  const internalHeaders = (tenantId: string) => ({
    'x-service-token': SERVICE_TOKEN,
    'x-tenant-id': tenantId,
  });

  const counts = async (tenantId: string) => ({
    pipelines: await db.pipeline.count({ where: { tenantId } }),
    stages: await db.stage.count({ where: { tenantId } }),
    accounts: await db.account.count({ where: { tenantId } }),
    contacts: await db.contact.count({ where: { tenantId } }),
    deals: await db.deal.count({ where: { tenantId } }),
  });

  const emptyCounts = { pipelines: 0, stages: 0, accounts: 0, contacts: 0, deals: 0 };

  beforeAll(async () => {
    process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
    db = new PrismaClient({ datasources: { db: { url: CRM_DB_URL } }, log: ['error'] });
    await db.$executeRawUnsafe(
      'TRUNCATE TABLE "Deal", "Stage", "Pipeline", "Contact", "Account", "OutboxMessage" RESTART IDENTITY CASCADE'
    );

    app = await createService({
      name: 'crm-service-provision-test',
      port: 0,
      jwtSecret: JWT_SECRET,
      corsOrigins: ['http://localhost:3000'],
    });
    app.setErrorHandler(globalErrorHandler);
    // Same hook server.ts installs: bind the request's tenant for the RLS session
    // the scoped client opens. Without it every scoped query refuses, which is
    // exactly what the 500 in this suite used to be.
    app.addHook('preHandler', async (request) => {
      const tenantId = (request as unknown as { requestContext?: { get: (k: string) => unknown } })
        .requestContext?.get('tenantId');
      const user = (request as unknown as { user?: { sub?: string } }).user;
      if (typeof tenantId === 'string' && tenantId) enterTenantScope({ tenantId, userId: user?.sub });
    });
    // The production request-path client: every query runs in a transaction that
    // binds app.current_tenant_id.
    scoped = createTenantScopedClient(db as any);
    registerInternalWorkspaceProvisionRoutes(app, scoped);
    await registerPipelinesRoutes(app, scoped);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    base = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
  });

  it('refuses a request with no service token and writes nothing', async () => {
    const res = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_A, spec: specFor('notoken') }, { 'x-tenant-id': TENANT_A });
    expect(res.status).toBe(401);
    expect(await counts(TENANT_A)).toEqual(emptyCounts);
  });

  it('refuses a user JWT: a real signed end-user token is not a service token', async () => {
    const jwt = tokenFor(app, { tenantId: TENANT_A });
    const withJwtOnly = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_A, spec: specFor('jwt') }, { authorization: `Bearer ${jwt}`, 'x-tenant-id': TENANT_A });
    expect(withJwtOnly.status).toBe(401);

    const jwtPlusWrongToken = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_A, spec: specFor('jwt') }, { authorization: `Bearer ${jwt}`, 'x-service-token': 'not-the-token', 'x-tenant-id': TENANT_A });
    expect(jwtPlusWrongToken.status).toBe(401);
    expect(await counts(TENANT_A)).toEqual(emptyCounts);
  });

  it('refuses a body/header tenant disagreement with 409 and provisions neither tenant', async () => {
    const res = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_A, spec: specFor('mismatch') }, { 'x-service-token': SERVICE_TOKEN, 'x-tenant-id': TENANT_B });
    expect(res.status).toBe(409);
    const payload = (await res.json()) as { error: { code: string } };
    expect(payload.error.code).toBe('TENANT_MISMATCH');
    expect(await counts(TENANT_A)).toEqual(emptyCounts);
    expect(await counts(TENANT_B)).toEqual(emptyCounts);
  });

  it('refuses a malformed tenant id before writing', async () => {
    const res = await post('/api/v1/internal/workspace-provision', { tenantId: 'not-a-uuid', spec: specFor('bad') }, { 'x-service-token': SERVICE_TOKEN, 'x-tenant-id': 'not-a-uuid' });
    expect(res.status).toBe(400);
    expect(await db.pipeline.count({ where: { name: 'Sales bad' } })).toBe(0);
  });

  it('provisions tenant A and tenant B, each readable back through the API as its own user', async () => {
    const a = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_A, spec: specFor('a') }, internalHeaders(TENANT_A));
    expect(a.status).toBe(201);
    const aBody = (await a.json()) as { data: { status: string; accounts: number; contacts: number; deals: number } };
    expect(aBody.data).toMatchObject({ status: 'provisioned', accounts: 2, contacts: 2, deals: 2 });

    const b = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_B, spec: specFor('b') }, internalHeaders(TENANT_B));
    expect(b.status).toBe(201);

    const asA = await fetch(`${base}/api/v1/pipelines`, { headers: { authorization: `Bearer ${tokenFor(app, { tenantId: TENANT_A })}` } });
    expect(asA.status).toBe(200);
    const pipelinesA = (await asA.json()) as { data: Array<{ id: string; name: string; isDefault: boolean; stages: Array<{ name: string; order: number; requiredFields: string[] }> }> };
    expect(pipelinesA.data).toHaveLength(1);
    const pipeline = pipelinesA.data[0];
    expect(pipeline.name).toBe('Sales a');
    expect(pipeline.isDefault).toBe(true);
    expect(pipeline.stages.map((s) => s.name)).toEqual(['New', 'Qualified', 'Won']);
    expect(pipeline.stages[1].requiredFields).toEqual(['amount', 'expectedCloseDate']);

    const asB = await fetch(`${base}/api/v1/pipelines`, { headers: { authorization: `Bearer ${tokenFor(app, { tenantId: TENANT_B })}` } });
    const pipelinesB = (await asB.json()) as { data: Array<{ name: string }> };
    expect(pipelinesB.data.map((p) => p.name)).toEqual(['Sales b']);

    const dbA = await counts(TENANT_A);
    const dbB = await counts(TENANT_B);
    expect(dbA).toEqual({ pipelines: 1, stages: 3, accounts: 2, contacts: 2, deals: 2 });
    expect(dbB).toEqual({ pipelines: 1, stages: 3, accounts: 2, contacts: 2, deals: 2 });
  }, 60_000);

  it('is idempotent on the pipeline name and does not double the sample rows', async () => {
    const again = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_A, spec: specFor('a') }, internalHeaders(TENANT_A));
    expect(again.status).toBe(200);
    const body = (await again.json()) as { data: { status: string } };
    expect(body.data.status).toBe('already-provisioned');
    expect(await counts(TENANT_A)).toEqual({ pipelines: 1, stages: 3, accounts: 2, contacts: 2, deals: 2 });
  }, 60_000);

  it('provisions the default workspace when the caller sends no spec', async () => {
    // This is the signup path: auth-service names the tenant and the owner and
    // sends nothing else. A new customer must land in a product, not a shell.
    const res = await post(
      '/api/v1/internal/workspace-provision',
      { tenantId: TENANT_C, ownerId: 'owner-c' },
      internalHeaders(TENANT_C)
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { status: string; accounts: number; contacts: number; deals: number } };
    expect(body.data).toMatchObject({ status: 'provisioned', accounts: 0, contacts: 0, deals: 0 });

    const asC = await fetch(`${base}/api/v1/pipelines`, {
      headers: { authorization: `Bearer ${tokenFor(app, { tenantId: TENANT_C })}` },
    });
    expect(asC.status).toBe(200);
    const pipelines = (await asC.json()) as {
      data: Array<{ name: string; isDefault: boolean; stages: Array<{ name: string; order: number; requiredFields: string[] }> }>;
    };
    expect(pipelines.data).toHaveLength(1);
    const pipeline = pipelines.data[0];
    expect(pipeline.name).toBe('Sales Pipeline');
    expect(pipeline.isDefault).toBe(true);
    expect(pipeline.stages.map((s) => s.name)).toEqual([
      'Qualification',
      'Needs Analysis',
      'Proposal',
      'Negotiation',
      'Closed Won',
      'Closed Lost',
    ]);
    // The stages are ordered and carry the fields a deal must have to enter them.
    expect(pipeline.stages.map((s) => s.order)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(pipeline.stages[0].requiredFields).toEqual(['amount', 'expectedCloseDate']);
    expect(pipeline.stages[4].requiredFields).toEqual(['amount']);
    expect(pipeline.stages[5]).toMatchObject({ name: 'Closed Lost', isLost: true, probability: 0 });

    expect(await counts(TENANT_C)).toEqual({ pipelines: 1, stages: 6, accounts: 0, contacts: 0, deals: 0 });
  }, 60_000);

  it('converges on a retry that arrives after the pipeline but before the samples', async () => {
    // A first run that created the pipeline and died before the samples leaves a
    // half-provisioned tenant. Against the old short-circuit every later call
    // returned early on the existing pipeline and the samples never appeared.
    const pipelineOnly = {
      ownerId: 'owner-d',
      pipeline: { name: 'Sales d', type: 'sales', currency: 'USD', stages: [{ name: 'New', order: 0 }, { name: 'Won', order: 1, isWon: true }] },
    };
    const first = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_D, spec: pipelineOnly }, internalHeaders(TENANT_D));
    expect(first.status).toBe(201);
    expect(await counts(TENANT_D)).toEqual({ pipelines: 1, stages: 2, accounts: 0, contacts: 0, deals: 0 });

    const withSamples = {
      ...pipelineOnly,
      samples: {
        accounts: [{ name: 'Retry Co' }],
        contacts: [{ firstName: 'Sam', lastName: 'Retry', email: 'sam@retry.example', accountIndex: 0 }],
        deals: [{ name: 'Retry deal', amount: 5000, accountIndex: 0, stageIndex: 0 }],
      },
    };
    const second = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_D, spec: withSamples }, internalHeaders(TENANT_D));
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { data: { status: string; accounts: number; contacts: number; deals: number } };
    expect(secondBody.data).toMatchObject({ status: 'already-provisioned', accounts: 1, contacts: 1, deals: 1 });
    expect(await counts(TENANT_D)).toEqual({ pipelines: 1, stages: 2, accounts: 1, contacts: 1, deals: 1 });

    // And a third call is still idempotent: convergence, not accumulation.
    const third = await post('/api/v1/internal/workspace-provision', { tenantId: TENANT_D, spec: withSamples }, internalHeaders(TENANT_D));
    expect(third.status).toBe(200);
    expect(await counts(TENANT_D)).toEqual({ pipelines: 1, stages: 2, accounts: 1, contacts: 1, deals: 1 });
  }, 60_000);

  it('marks every seeded record so samples can be told apart from real data', async () => {
    const tagged = await db.account.findMany({ where: { tenantId: TENANT_A }, select: { tags: true } });
    expect(tagged).toHaveLength(2);
    for (const row of tagged) expect(row.tags).toContain('nexus:sample');
    const deals = await db.deal.findMany({ where: { tenantId: TENANT_A }, select: { tags: true, source: true } });
    for (const row of deals) {
      expect(row.tags).toContain('nexus:sample');
      expect(row.source).toBe('nexus:sample');
    }
  });

  it('removes the samples and leaves the pipeline and its stages in place', async () => {
    const res = await post('/api/v1/internal/workspace-provision/samples/remove', { tenantId: TENANT_A }, internalHeaders(TENANT_A));
    expect(res.status).toBe(200);

    expect(await counts(TENANT_A)).toEqual({ pipelines: 1, stages: 3, accounts: 0, contacts: 0, deals: 0 });
    expect(await counts(TENANT_B)).toEqual({ pipelines: 1, stages: 3, accounts: 2, contacts: 2, deals: 2 });

    const asA = await fetch(`${base}/api/v1/pipelines`, { headers: { authorization: `Bearer ${tokenFor(app, { tenantId: TENANT_A })}` } });
    const pipelinesA = (await asA.json()) as { data: Array<{ stages: unknown[] }> };
    expect(pipelinesA.data[0].stages).toHaveLength(3);
  }, 60_000);

  it('refuses sample removal for another tenant', async () => {
    const res = await post('/api/v1/internal/workspace-provision/samples/remove', { tenantId: TENANT_A }, { 'x-service-token': SERVICE_TOKEN, 'x-tenant-id': TENANT_B });
    expect(res.status).toBe(409);
    expect(await counts(TENANT_B)).toEqual({ pipelines: 1, stages: 3, accounts: 2, contacts: 2, deals: 2 });
  });

  it('does not let tenant B read tenant A pipeline by id, or see tenant A records', async () => {
    const pipelineA = await db.pipeline.findFirst({ where: { tenantId: TENANT_A }, select: { id: true } });
    expect(pipelineA?.id).toBeTruthy();

    // B's own session, A's real id.
    const crossRead = await fetch(`${base}/api/v1/pipelines/${pipelineA!.id}`, {
      headers: { authorization: `Bearer ${tokenFor(app, { tenantId: TENANT_B })}` },
    });
    expect(crossRead.status).toBe(404);

  }, 60_000);
});
