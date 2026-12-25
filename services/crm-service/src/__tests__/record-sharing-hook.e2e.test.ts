/**
 * The sharing HOOK, against routes that do not check sharing themselves.
 *
 * WHY THIS FILE EXISTS: record-sharing.test.ts covers the five record roots, the five
 * unfiltered lists, and one sub-resource - /deals/:id/activities - whose route calls
 * canAccessRecord itself. So none of it exercises the hook: the hook could have been
 * dead code and that suite would still have been green, and for a while it was. The
 * guard matched the concrete URL against a template, so it never fired on a real
 * request, and only a test that hits a route with no check of its own can see that.
 *
 * WHAT IS PROVEN
 *   1. A refused caller is refused on /contacts/:id/consents, a route whose only gate is
 *      the hook: 403 with the record wording.
 *   2. The same caller reading their own contact's consents gets 200, so the refusal is a
 *      decision and not a guard that refuses everything.
 *   3. A list scoped to a parent the caller cannot read is refused, not emptied.
 *   4. The same list for the parent's owner is served.
 *
 * Skips itself when no database is configured, and says so.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { createService, createTenantScopedClient, enterTenantScope, globalErrorHandler } from '@nexus/service-utils';
import { resetDatabase } from '@nexus/testing';
import { recordSharingGuard } from '../lib/record-sharing-guard.js';
import { registerRecordVisibility } from '../routes/record-visibility.routes.js';
import { registerConsentRoutes } from '../routes/consent.routes.js';
import { registerActivitiesRoutes } from '../routes/activities.routes.js';

const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
process.env.AUDIT_TRAIL = process.env.AUDIT_TRAIL ?? 'off';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';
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
  console.warn(`[crm-sharing-hook] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

describeWithDb('the record-sharing hook on routes that do not check sharing', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let appClient: PrismaClient;
  let app: Awaited<ReturnType<typeof createService>>;
  let scoped: ReturnType<typeof createTenantScopedClient<PrismaClient>>;

  const TENANT_A = 'tenant-a';
  const USER_A = 'user-a';
  const USER_B = 'user-b';

  const READ_PERMISSIONS = [
    'accounts:read', 'contacts:read', 'deals:read', 'leads:read', 'activities:read',
  ];

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });

    app = await createService({
      name: 'crm-service-sharing-hook-test',
      port: 0,
      jwtSecret: JWT_SECRET,
      corsOrigins: ['http://localhost:3000'],
    });
    app.setErrorHandler(globalErrorHandler);

    scoped = createTenantScopedClient(appClient);
    // Same order as src/server.ts: the tenant binding, then the sharing hook.
    app.addHook('preHandler', async (request) => {
      const tenantId = (request as unknown as { requestContext?: { get: (k: string) => unknown } })
        .requestContext?.get('tenantId');
      const user = (request as unknown as { user?: { sub?: string } }).user;
      if (typeof tenantId === 'string' && tenantId) enterTenantScope({ tenantId, userId: user?.sub });
    });
    app.addHook('preHandler', recordSharingGuard(scoped as never));

    registerRecordVisibility(app, scoped as never);
    await registerConsentRoutes(app, scoped as never);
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

  const get = (url: string, sub: string) =>
    app.inject({ method: 'GET', url, headers: { authorization: tokenFor(TENANT_A, sub) } });

  async function seedOwnedByUserA() {
    const account = await owner.account.create({
      data: { id: cuid(), tenantId: TENANT_A, ownerId: USER_A, name: 'Hook Co' } as never,
    });
    const contact = await owner.contact.create({
      data: {
        id: cuid(), tenantId: TENANT_A, ownerId: USER_A, accountId: account.id,
        firstName: 'Ada', lastName: 'Hook', email: `ada.${randomBytes(3).toString('hex')}@example.com`,
      } as never,
    });
    const activity = await owner.activity.create({
      data: {
        id: cuid(), tenantId: TENANT_A, ownerId: USER_A, type: 'CALL', subject: 'Call',
        description: 'x', accountId: account.id,
      } as never,
    });
    return { account, contact, activity };
  }

  it('does not distinguish private from absent in the visibility probe while protecting actual data', async () => {
    const { contact } = await seedOwnedByUserA();
    const url = '/api/v1/contacts/' + contact.id;
    const hidden = await get(url + '/visibility', USER_B);
    const absent = await get('/api/v1/contacts/missing/visibility', USER_B);
    expect(hidden.statusCode).toBe(200);
    expect(absent.statusCode).toBe(200);
    expect(hidden.json()).toEqual({ success: true, data: { readable: false } });
    expect(absent.json()).toEqual(hidden.json());
    expect((await get(url + '/visibility', USER_A)).json().data.readable).toBe(true);
    expect((await get(url + '/consents', USER_B)).statusCode).toBe(403);
  });

  it('refuses a sub-route whose route has no check of its own, and serves it to the owner', async () => {
    const { contact } = await seedOwnedByUserA();
    const url = `/api/v1/contacts/${contact.id}/consents`;

    const refused = await get(url, USER_B);
    expect(refused.statusCode, `expected the hook to refuse, got: ${refused.payload}`).toBe(403);
    expect(JSON.parse(refused.payload).error.code).toBe('FORBIDDEN');

    const allowed = await get(url, USER_A);
    expect(allowed.statusCode, `the owner must still read their own contact's consents: ${allowed.payload}`).toBe(200);
  });

  it('refuses a list scoped to a parent the caller cannot read, and serves it to the owner', async () => {
    const { account } = await seedOwnedByUserA();
    const url = `/api/v1/activities?accountId=${account.id}`;

    const refused = await get(url, USER_B);
    expect(refused.statusCode, `expected the parent check to refuse, got: ${refused.payload}`).toBe(403);

    const allowed = await get(url, USER_A);
    expect(allowed.statusCode, `the parent's owner must still read the feed: ${allowed.payload}`).toBe(200);
  });
});
