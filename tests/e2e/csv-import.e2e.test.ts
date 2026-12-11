/**
 * End-to-end coverage for the launch core loop: import records, then read them
 * back through the CRM's own read paths.
 *
 * Two rules this file follows, both learned the hard way in this repo:
 *   1. Assert records, never events. An import that publishes `contact.created`
 *      while nothing consumes it reports success and creates nothing.
 *   2. A surface that exists in a source file is not a surface that is
 *      mounted. `routes/bulk.ts` exported handlers that replied 201 with
 *      invented ids and was never registered by anything. The route-reachability
 *      block at the bottom fails when a route the product depends on is absent
 *      from the running app or answers without a permission check.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Authorization plumbing is not the contract under test here; these helpers
// would otherwise reach for a live sharing service.
//
// filterReadableRecords is (prisma, tenantId, jwt, module, records). Getting
// that signature wrong once returned the module name where the rows belong and
// looked exactly like a product serialiser defect, so it is spelled out.
vi.mock('../../services/crm-service/src/lib/access-context.js', () => ({
  buildReadAccessContext: async () => ({ unrestricted: true }),
  // The list path resolves the caller's reporting sub-tree for sharing's
  // hierarchy branch. Without this the mock hands the route `undefined` where a
  // function belongs, and the failure reads as a 500 from the list endpoint
  // rather than as a mock that fell behind the module it stands in for.
  resolveSubordinateIds: async () => new Set<string>(),
}));
vi.mock('../../services/crm-service/src/lib/sharing.js', () => ({
  canAccessRecord: async () => true,
  filterReadableRecords: async (
    _prisma: unknown,
    _tenantId: string,
    _jwt: unknown,
    _module: string,
    records: unknown[]
  ) => records,
  isSharingConfigured: async () => false,
}));

import { registerImportRoutes } from '../../services/data-service/src/routes/import.routes.js';
import { registerContactsRoutes } from '../../services/crm-service/src/routes/contacts.routes.js';
import { registerAccountsRoutes } from '../../services/crm-service/src/routes/accounts.routes.js';
import { registerCoreLoopRoutes } from '../../services/crm-service/src/routes/core-loop.routes.js';
import { registerAllRoutes } from '../../services/crm-service/src/routes/index.js';
import { createStore, createRecordingProducer, listRows } from './helpers/store.js';

const TENANT = 'ten_e2e_import';
const ADMIN = {
  tenantId: TENANT,
  sub: 'usr_e2e_admin',
  userId: 'usr_e2e_admin',
  email: 'admin@e2e.test',
  roles: ['ADMIN'],
  permissions: ['*'],
};
const NOBODY = {
  tenantId: TENANT,
  sub: 'usr_e2e_nobody',
  userId: 'usr_e2e_nobody',
  email: 'nobody@e2e.test',
  roles: ['VIEWER'],
  permissions: [],
};

interface Harness {
  app: FastifyInstance;
  published: Array<{ topic: string; message: Record<string, unknown> }>;
  tables: Record<string, Row[]>;
  close: () => Promise<void>;
}

/** The import path plus the read paths the import is read back through. */
async function createHarness(): Promise<Harness> {
  const { prisma, tables } = createStore();
  const { published, producer } = createRecordingProducer();

  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (request) => {
    (request as unknown as { user: Record<string, unknown> }).user = ADMIN;
  });

  await registerImportRoutes(app as never, prisma, producer as never);
  await registerContactsRoutes(app as never, prisma, producer as never);
  await registerAccountsRoutes(app as never, prisma, producer as never);
  await registerCoreLoopRoutes(app as never, prisma, producer as never);
  await app.ready();

  return { app, published, tables, close: async () => { await app.close(); } };
}

describe('e2e: the retired data-service import path', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it.each([
    ['contacts', '/api/v1/contacts/bulk'],
    ['accounts', '/api/v1/accounts/bulk'],
    ['deals', '/api/v1/deals/import'],
  ])('POST /api/v1/import/%s answers 410 and names the CRM endpoint that replaced it', async (module, replacement) => {
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/import/${module}`,
      payload: { fileName: 'x.csv', csvBase64: Buffer.from('a,b\n1,2').toString('base64') },
    });

    // Retired, not silently broken: it used to report imported=N and store
    // nothing, which is the worst of both. 410 plus a pointer is honest.
    expect(res.statusCode).toBe(410);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('GONE');
    expect(body.error.message).toContain(replacement);
    expect(harness.tables.contact).toHaveLength(0);
    expect(harness.tables.account).toHaveLength(0);
  });
});

describe('e2e: the CRM core-loop write paths', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it('POST /contacts/bulk creates contacts the CRM read path returns', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/contacts/bulk',
      payload: {
        contacts: [
          { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' },
          { firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com' },
        ],
      },
    });
    expect([200, 201]).toContain(res.statusCode);

    const list = await harness.app.inject({ method: 'GET', url: '/api/v1/contacts?limit=50' });
    expect(list.statusCode).toBe(200);
    const rows = listRows(list.payload) as Array<{ email?: string }>;
    expect(
      rows.map((r) => r.email).sort(),
      `POST /contacts/bulk replied ${res.statusCode} but the CRM contacts read path returned ${rows.length} records`
    ).toEqual(['ada@example.com', 'grace@example.com']);
  });

  it('POST /accounts/bulk creates accounts the CRM read path returns', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/accounts/bulk',
      // /accounts/bulk has its own BulkAccountsBodySchema, so the rows travel
      // under `accounts`. (It validated against the contacts schema at one
      // point, which is why this line is worth a comment.)
      payload: {
        accounts: [
          { name: 'Analytical Engines', website: 'https://analytical.example' },
          { name: 'Compilers Inc', website: 'https://compilers.example' },
        ],
      },
    });
    expect([200, 201]).toContain(res.statusCode);

    const list = await harness.app.inject({ method: 'GET', url: '/api/v1/accounts?limit=50' });
    expect(list.statusCode).toBe(200);
    const rows = listRows(list.payload) as Array<{ name?: string }>;
    expect(
      rows.map((r) => r.name).sort(),
      `POST /accounts/bulk replied ${res.statusCode} but the CRM accounts read path returned ${rows.length} records`
    ).toEqual(['Analytical Engines', 'Compilers Inc']);
  });

  it('POST /deals/import creates deals that are readable back', async () => {
    harness.tables.pipeline.push({
      id: 'cpipeline0000000000000001', tenantId: TENANT, name: 'Sales', isDefault: true, createdAt: new Date(),
    });
    harness.tables.stage.push({
      id: 'cstage000000000000000001', tenantId: TENANT, pipelineId: 'cpipeline0000000000000001',
      name: 'Discovery', order: 1, probability: 10, createdAt: new Date(),
    });

    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/deals/import',
      payload: { rows: [{ name: 'Acme renewal', amount: 42000 }, { name: 'Globex new logo', amount: 18000 }] },
    });
    expect([200, 201]).toContain(res.statusCode);

    const deals = harness.tables.deal;
    expect(
      deals.map((d) => d.name).sort(),
      `POST /deals/import replied ${res.statusCode} but the deal store holds ${deals.length} deals`
    ).toEqual(['Acme renewal', 'Globex new logo']);
  });
});

/**
 * Route reachability and permission checks.
 *
 * `routes/bulk.ts` shipped handlers that replied 201 with invented ids and was
 * never registered by anything, so the endpoints existed on paper and not in
 * the app. This block registers the whole CRM route set the way server.ts does
 * and asks the running app, not the source tree, whether each launch-critical
 * route is there and whether it answers without permission.
 */
describe('e2e: every launch-critical CRM route is mounted and permission-checked', () => {
  let app: FastifyInstance;
  let store: ReturnType<typeof createStore>;
  let currentUser: Record<string, unknown>;

  beforeEach(async () => {
    store = createStore();
    const { producer } = createRecordingProducer();
    currentUser = ADMIN;
    app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => {
      (request as unknown as { user: Record<string, unknown> }).user = currentUser;
    });
    await registerAllRoutes(app as never, store.prisma, producer as never);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  /** The routes the launch actually depends on, with the method the UI uses. */
  const CRITICAL: Array<{ method: 'GET' | 'POST' | 'PATCH'; url: string }> = [
    { method: 'GET', url: '/api/v1/contacts' },
    { method: 'POST', url: '/api/v1/contacts' },
    { method: 'POST', url: '/api/v1/contacts/bulk' },
    { method: 'GET', url: '/api/v1/accounts' },
    { method: 'POST', url: '/api/v1/accounts' },
    { method: 'POST', url: '/api/v1/accounts/bulk' },
    { method: 'GET', url: '/api/v1/deals' },
    { method: 'POST', url: '/api/v1/deals' },
    { method: 'POST', url: '/api/v1/deals/import' },
    { method: 'GET', url: '/api/v1/pipelines' },
    { method: 'GET', url: '/api/v1/activities' },
  ];

  it.each(CRITICAL)('$method $url is mounted on the running app', ({ method, url }) => {
    expect(
      app.hasRoute({ method, url }),
      `${method} ${url} is not registered on the app. A handler for it may exist in a source file; nothing serves it.`
    ).toBe(true);
  });

  it.each(CRITICAL)('$method $url is not reachable without permission', async ({ method, url }) => {
    currentUser = NOBODY;
    const res = await app.inject({ method, url, payload: {} });
    // 404 would mean the route is not there; 200 would mean it answered
    // without a permission check. Both are failures, and they are different
    // failures, so the message says which one happened.
    expect(
      res.statusCode,
      res.statusCode === 404
        ? `${method} ${url} answered 404: the route is not mounted`
        : `${method} ${url} answered ${res.statusCode} to a caller with no permissions`
    ).toBe(403);
  });

  it('a route that was never registered does not pass the same check', () => {
    // The check above is only worth something if it can fail. /bulk/contacts
    // came from the deleted routes/bulk.ts and must stay absent.
    expect(app.hasRoute({ method: 'POST', url: '/api/v1/bulk/contacts' })).toBe(false);
  });
});
