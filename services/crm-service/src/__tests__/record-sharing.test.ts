/**
 * Record-level sharing, against a real database, as the non-owner application
 * role: the second-user refusal on every record type, and the tenant boundary
 * underneath it.
 *
 * WHAT IS PROVEN
 *   1. NEGATIVE CONTROL: the app role with no tenant bound reads no record.
 *   2. SAME TENANT, SECOND USER: with no OrgWideDefault row for the module (the
 *      state a new tenant is in), a colleague is refused on accounts, contacts,
 *      deals, leads AND activities, by id and in the list. This is the case that
 *      used to return the record, because an unconfigured module was public.
 *   3. CROSS TENANT: a tenant-B user cannot read a tenant-A record through the
 *      route, and the app role with tenant-B bound cannot select the row at all,
 *      which is the database refusing rather than the query remembering to filter.
 *   4. NOT A LOCKOUT: with the module PRIVATE, the owner still reads their own
 *      record, and a manual share still admits the colleague at the level it
 *      grants. PUBLIC_READ_WRITE keeps the behaviour the backfill migration
 *      writes for existing tenants.
 *   5. Activities on a deal the caller cannot read are not readable through the
 *      deal's activity feed, which was the same leak behind a different URL.
 *
 * The suite skips itself when no database is configured, and says so.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { createService, createTenantScopedClient, enterTenantScope, globalErrorHandler } from '@nexus/service-utils';
import { resetDatabase } from '@nexus/testing';
import { recordSharingGuard } from '../lib/record-sharing-guard.js';
import { registerAccountsRoutes } from '../routes/accounts.routes.js';
import { registerContactsRoutes } from '../routes/contacts.routes.js';
import { registerDealsRoutes } from '../routes/deals.routes.js';
import { registerLeadsRoutes } from '../routes/leads.routes.js';
import { registerActivitiesRoutes } from '../routes/activities.routes.js';

const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
process.env.AUDIT_TRAIL = process.env.AUDIT_TRAIL ?? 'off';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';
// Team resolution would otherwise call auth-service on every check; point it at a
// closed port so it fails closed to the caller's own id, which is the behaviour a
// resolver outage produces in production.
process.env.AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL ?? 'http://127.0.0.1:9';

const OWNER_URL = process.env.CRM_TEST_SHARING_DATABASE_URL ?? process.env.CRM_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.CRM_TEST_SHARING_APP_DATABASE_URL ?? process.env.CRM_TEST_ISOLATION_APP_DATABASE_URL ?? '';

const producer = {
  connect: async () => undefined,
  disconnect: async () => undefined,
  publish: async () => undefined,
  publishBatch: async () => undefined,
};

function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[crm-sharing] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

describeWithDb('record-level sharing', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let appClient: PrismaClient;
  let app: Awaited<ReturnType<typeof createService>>;
  let scoped: ReturnType<typeof createTenantScopedClient<PrismaClient>>;

  const TENANT_A = 'tenant-a';
  const TENANT_B = 'tenant-b';
  const USER_A = 'user-a';
  const USER_B = 'user-b';

  const READ_PERMISSIONS = [
    'accounts:read', 'accounts:create', 'accounts:update', 'accounts:delete',
    'contacts:read', 'contacts:create', 'contacts:update', 'contacts:delete',
    'deals:read', 'deals:create', 'deals:update', 'deals:delete',
    'leads:read', 'leads:create', 'leads:update', 'leads:delete',
    'activities:read', 'activities:create', 'activities:update', 'activities:delete',
  ];

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });

    app = await createService({
      name: 'crm-service-sharing-test',
      port: 0,
      jwtSecret: JWT_SECRET,
      corsOrigins: ['http://localhost:3000'],
    });
    app.setErrorHandler(globalErrorHandler);

    // The wiring under test, as in src/server.ts.
    scoped = createTenantScopedClient(appClient);
    app.addHook('preHandler', async (request) => {
      const tenantId = (request as unknown as { requestContext?: { get: (k: string) => unknown } })
        .requestContext?.get('tenantId');
      const user = (request as unknown as { user?: { sub?: string } }).user;
      if (typeof tenantId === 'string' && tenantId) enterTenantScope({ tenantId, userId: user?.sub });
    });

    // The hook is registered in server.ts, and this harness builds its own app,
    // so it has to register the same preHandler or the sub-routes below are
    // never guarded here. Same call, same order as server.ts.
    app.addHook('preHandler', recordSharingGuard(scoped as never));

    await registerAccountsRoutes(app, scoped as never, producer as never);
    await registerContactsRoutes(app, scoped as never, producer as never);
    await registerDealsRoutes(app, scoped as never, producer as never);
    await registerLeadsRoutes(app, scoped as never, producer as never);
    await registerActivitiesRoutes(app, scoped as never, producer as never);
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appClient?.$disconnect();
    await owner?.$disconnect();
  });

  beforeEach(async () => {
    await resetDatabase(owner);
  });

  const jwt = () => (app as unknown as { jwt: { sign: (payload: object) => string } }).jwt;
  const tokenFor = (tenantId: string, sub: string) =>
    `Bearer ${jwt().sign({ sub, tenantId, email: `${sub}@example.com`, roles: ['SALES_REP'], permissions: READ_PERMISSIONS })}`;
  const cuid = () => `c${randomBytes(9).toString('hex')}`;

  const get = async (url: string, tenantId: string, sub: string) => {
    const response = await app.inject({ method: 'GET', url, headers: { authorization: tokenFor(tenantId, sub) } });
    expect(
      response.payload,
      `${url}: the route must exist, not answer Fastify's route miss`
    ).not.toMatch(/"message":"Route (GET|POST|PATCH|PUT|DELETE):/);
    return response;
  };

  const rows = (payload: string): { id: string }[] => {
    const body = JSON.parse(payload) as { data?: { data?: { id: string }[] } };
    return body.data?.data ?? [];
  };

  /** One record of every type, all owned by USER_A in `tenantId`. */
  async function seedEverything(tenantId: string) {
    const account = await owner.account.create({
      data: { id: cuid(), tenantId, ownerId: USER_A, name: `Account ${tenantId}` } as never,
    });
    const contact = await owner.contact.create({
      data: {
        id: cuid(), tenantId, ownerId: USER_A, accountId: account.id,
        firstName: 'Ada', lastName: 'Boundary', email: `ada.${randomBytes(3).toString('hex')}@example.com`,
      } as never,
    });
    const pipeline = await owner.pipeline.create({ data: { tenantId, name: `Pipeline ${tenantId}` } as never });
    const stage = await owner.stage.create({
      data: { tenantId, pipelineId: pipeline.id, name: 'Discovery', order: 0 } as never,
    });
    const deal = await owner.deal.create({
      data: {
        id: cuid(), tenantId, ownerId: USER_A, accountId: account.id,
        pipelineId: pipeline.id, stageId: stage.id, name: `Deal ${tenantId}`, amount: 1000,
      } as never,
    });
    const lead = await owner.lead.create({
      data: { id: cuid(), tenantId, ownerId: USER_A, firstName: 'Lea', lastName: 'Boundary' } as never,
    });
    const activity = await owner.activity.create({
      data: {
        id: cuid(), tenantId, ownerId: USER_A, type: 'CALL', subject: `Call with ${tenantId}`,
        description: 'Discussed the renewal.', dealId: deal.id, accountId: account.id,
      } as never,
    });
    return { account, contact, deal, lead, activity };
  }

  const setOwd = (tenantId: string, module: string, accessLevel: string) =>
    owner.orgWideDefault.create({ data: { tenantId, module, accessLevel, grantHierarchyAccess: true } as never });

  it('NEGATIVE CONTROL: the app role with no tenant bound reads no record', async () => {
    await seedEverything(TENANT_A);
    expect(await appClient.$queryRawUnsafe('SELECT id FROM "Account"')).toEqual([]);
    expect(await appClient.$queryRawUnsafe('SELECT id FROM "Activity"')).toEqual([]);
  });

  it('refuses a second user on accounts, contacts, deals, leads and activities when nothing is configured', async () => {
    const seeded = await seedEverything(TENANT_A);

    for (const [label, url] of [
      ['account', `/api/v1/accounts/${seeded.account.id}`],
      ['contact', `/api/v1/contacts/${seeded.contact.id}`],
      ['deal', `/api/v1/deals/${seeded.deal.id}`],
      ['lead', `/api/v1/leads/${seeded.lead.id}`],
      ['activity', `/api/v1/activities/${seeded.activity.id}`],
    ] as const) {
      const response = await get(url, TENANT_A, USER_B);
      expect(response.statusCode, `${label}: ${response.payload}`).toBe(403);
    }

    for (const url of [
      '/api/v1/accounts', '/api/v1/contacts', '/api/v1/deals', '/api/v1/leads', '/api/v1/activities',
    ]) {
      const response = await get(url, TENANT_A, USER_B);
      expect(response.statusCode, `${url}: ${response.payload}`).toBe(200);
      expect(rows(response.payload), `${url} must not list another user's records`).toEqual([]);
    }
  });

  it('serves the owner their own records with nothing configured', async () => {
    const seeded = await seedEverything(TENANT_A);
    for (const url of [
      `/api/v1/accounts/${seeded.account.id}`,
      `/api/v1/contacts/${seeded.contact.id}`,
      `/api/v1/deals/${seeded.deal.id}`,
      `/api/v1/leads/${seeded.lead.id}`,
      `/api/v1/activities/${seeded.activity.id}`,
    ]) {
      const response = await get(url, TENANT_A, USER_A);
      expect(response.statusCode, `${url}: ${response.payload}`).toBe(200);
    }
    const list = await get('/api/v1/accounts', TENANT_A, USER_A);
    expect(rows(list.payload).map((r) => r.id)).toContain(seeded.account.id);
  });

  it('refuses the timeline, attachments and audit of a record the caller cannot read', async () => {
    const seeded = await seedEverything(TENANT_A);

    for (const suffix of ['timeline', 'attachments', 'audit']) {
      const refused = await get(`/api/v1/accounts/${seeded.account.id}/${suffix}`, TENANT_A, USER_B);
      expect(refused.statusCode, `accounts/${suffix} as a refused caller: ${refused.payload}`).toBe(403);
      expect(refused.payload).toContain('You do not have read access to this record');
    }

    // The control: the same three routes for the owner must not be refused, or the
    // assertions above would pass on a guard that refuses everything.
    for (const suffix of ['timeline', 'attachments', 'audit']) {
      const allowed = await get(`/api/v1/accounts/${seeded.account.id}/${suffix}`, TENANT_A, USER_A);
      expect(allowed.statusCode, `accounts/${suffix} as the owner: ${allowed.payload}`).not.toBe(403);
    }
  });

  it('refuses a tenant-B user a tenant-A record, and the database refuses it too', async () => {
    const seeded = await seedEverything(TENANT_A);

    for (const url of [
      `/api/v1/accounts/${seeded.account.id}`,
      `/api/v1/contacts/${seeded.contact.id}`,
      `/api/v1/deals/${seeded.deal.id}`,
      `/api/v1/leads/${seeded.lead.id}`,
      `/api/v1/activities/${seeded.activity.id}`,
    ]) {
      const response = await get(url, TENANT_B, USER_B);
      // 404 is what the tenant-scoped read produces; 403 is a refusal. Either is
      // a refusal, and anything in the 2xx range is a breach.
      expect([403, 404], `${url}: ${response.payload}`).toContain(response.statusCode);
    }

    const leaked = await appClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, TENANT_B);
      return tx.$queryRawUnsafe<{ id: string }[]>(
        'SELECT id FROM "Account" WHERE id = $1',
        seeded.account.id
      );
    });
    expect(leaked, 'the app role bound to tenant-b must not see a tenant-a row').toEqual([]);
  });

  it('PRIVATE is not a lockout: the owner reads, a manual share admits the colleague at its level', async () => {
    const seeded = await seedEverything(TENANT_A);
    await setOwd(TENANT_A, 'account', 'PRIVATE');

    expect((await get(`/api/v1/accounts/${seeded.account.id}`, TENANT_A, USER_A)).statusCode).toBe(200);
    expect((await get(`/api/v1/accounts/${seeded.account.id}`, TENANT_A, USER_B)).statusCode).toBe(403);

    await owner.manualShare.create({
      data: {
        tenantId: TENANT_A, module: 'account', recordId: seeded.account.id,
        granteeType: 'USER', granteeId: USER_B, accessLevel: 'READ', createdBy: USER_A,
      } as never,
    });

    expect((await get(`/api/v1/accounts/${seeded.account.id}`, TENANT_A, USER_B)).statusCode).toBe(200);
  });

  it('PUBLIC_READ_WRITE keeps the behaviour the backfill writes for existing tenants', async () => {
    const seeded = await seedEverything(TENANT_A);
    await setOwd(TENANT_A, 'account', 'PUBLIC_READ_WRITE');
    expect((await get(`/api/v1/accounts/${seeded.account.id}`, TENANT_A, USER_B)).statusCode).toBe(200);
  });

  it("does not serve a deal's activities to a user who cannot read the deal", async () => {
    const seeded = await seedEverything(TENANT_A);
    await setOwd(TENANT_A, 'deal', 'PRIVATE');

    expect((await get(`/api/v1/deals/${seeded.deal.id}`, TENANT_A, USER_B)).statusCode).toBe(403);
    const feed = await get(`/api/v1/deals/${seeded.deal.id}/activities`, TENANT_A, USER_B);
    expect(feed.statusCode, feed.payload).toBe(403);
    // The owner still gets the feed.
    const ownerFeed = await get(`/api/v1/deals/${seeded.deal.id}/activities`, TENANT_A, USER_A);
    expect(ownerFeed.statusCode, ownerFeed.payload).toBe(200);
  });
});
