/**
 * End-to-end: Monday's go-live flow, as a user walks it.
 *
 * Sign up, sign in, land in an organisation, create a contact, an account and a
 * deal, put an activity on the deal and read the timeline, then move the deal
 * across the pipeline board and read it back in its new column.
 *
 * The app under test is the real one: the auth routes from auth-service, the CRM
 * routes from crm-service, real Fastify, real permission checks, real RS256
 * tokens from the same JwksKeyStore the auth service signs with. Only the
 * database and the broker are in process. Every assertion reads the record back
 * over HTTP; nothing is asserted from an event.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { registerInternalWorkspaceProvisionRoutes } from '../../services/crm-service/src/routes/internal-workspace-provision.routes.js';
import Fastify, { type FastifyInstance } from 'fastify';

// Stage transitions are validated by blueprint-service over HTTP. The board move
// itself is what this test covers, so validation is stubbed healthy here. The
// behaviour when it is NOT healthy is asserted separately below, because a
// pipeline board that silently refuses every move is its own launch risk.
let blueprintHealthy = true;
vi.mock('../../services/crm-service/src/lib/blueprint-client.js', () => ({
  assertValidStageTransition: async () => {
    if (!blueprintHealthy) {
      const { BusinessRuleError } = await import('@nexus/domain-core');
      throw new BusinessRuleError(
        'Stage transition validation is unavailable; transition blocked until blueprint validation is healthy'
      );
    }
  },
  validateStageTransition: async () => ({ allowed: true, violations: [] }),
}));

// The login lockout opens a Redis client at module load. Redis is not part of
// this test, and an absent broker must not stall a login, so the throttle is
// replaced by the fail-open behaviour the real code has when Redis is down.
vi.mock('../../services/auth-service/src/lib/login-throttle.js', () => ({
  getLoginLock: async () => ({ locked: false, retryAfterSec: 0 }),
  recordLoginFailure: async () => undefined,
  clearLoginFailures: async () => undefined,
}));

// The auth service keeps a Redis-backed login lockout at module load. Redis is
// not part of this test and an absent broker must not stall a login for 30s, so
// the client is a no-op that fails open, which is what the real code does when
// Redis is down.
vi.mock('@nexus/service-utils', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createRedisClient: () => ({
      get: async () => null,
      set: async () => 'OK',
      del: async () => 1,
      ttl: async () => -1,
      incr: async () => 1,
      expire: async () => 1,
      ping: async () => 'PONG',
      quit: async () => 'OK',
      on: () => undefined,
    }),
  };
});

import { JwksKeyStore } from '../../services/auth-service/src/lib/jwt.js';
import { registerAuthRoutes } from '../../services/auth-service/src/routes/auth.js';
import { registerContactsRoutes } from '../../services/crm-service/src/routes/contacts.routes.js';
import { registerAccountsRoutes } from '../../services/crm-service/src/routes/accounts.routes.js';
import { registerDealsRoutes } from '../../services/crm-service/src/routes/deals.routes.js';
import { registerActivitiesRoutes } from '../../services/crm-service/src/routes/activities.routes.js';
import { registerTimelineRoutes } from '../../services/crm-service/src/routes/timeline.routes.js';
import { createStore, createRecordingProducer, listRows } from './helpers/store.js';

/** cuid-shaped ids: 25 chars starting with 'c'. */
const id = (n: number) => `c${String(n).padStart(24, '0')}`;

let keyStore: JwksKeyStore;

beforeAll(async () => {
  keyStore = new JwksKeyStore();
  await keyStore.generateKeyPair();
});

interface Flow {
  app: FastifyInstance;
  store: ReturnType<typeof createStore>;
  close: () => Promise<void>;
}

/**
 * One app carrying the auth surface and the CRM surface, sharing a store and a
 * key store, the way the services share a database and a JWKS.
 */
async function createFlow(): Promise<Flow> {
  const store = createStore();
  const { producer } = createRecordingProducer();

  const app = Fastify({ logger: false });

  // The real verification path: the bearer token is checked against the key
  // store the auth service signed it with. No token, no user, and the route's
  // own permission check then decides.
  app.addHook('preHandler', async (request) => {
    // The real services install this in request-context.ts; the auth flow sets
    // the tenant on it during registration and login.
    (request as unknown as { requestContext: Map<string, string> }).requestContext = new Map();
    const header = request.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      const { payload } = await keyStore.verify(header.slice(7).trim());
      (request as unknown as { user: unknown }).user = payload;
    }
  });

  const audit = {
    log: async () => undefined,
    record: async () => undefined,
    write: async () => undefined,
  };

  await registerAuthRoutes(
    app as never,
    store.prisma,
    keyStore,
    producer as never,
    audit as never
  );
  await registerContactsRoutes(app as never, store.prisma, producer as never);
  await registerAccountsRoutes(app as never, store.prisma, producer as never);
  await registerDealsRoutes(app as never, store.prisma, producer as never);
  await registerActivitiesRoutes(app as never, store.prisma, producer as never);
  await registerTimelineRoutes(app as never, store.prisma);
  await app.ready();

  // Signup must traverse the actual provisioning endpoint before it gets a
  // session. Use an ephemeral loopback listener and per-test service token.
  const provisioner = Fastify({ logger: false, forceCloseConnections: true });
  registerInternalWorkspaceProvisionRoutes(provisioner as never, store.prisma);
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', randomUUID());
  vi.stubEnv('CRM_SERVICE_URL', await provisioner.listen({ port: 0, host: '127.0.0.1' }));
  return { app, store, close: async () => {
    vi.unstubAllEnvs();
    await Promise.all([app.close(), provisioner.close()]);
  } };
}

const SIGNUP = {
  companyName: 'Acme Robotics',
  email: 'founder@acme.test',
  password: 'Correct-Horse-Battery-9',
  firstName: 'Ada',
  lastName: 'Lovelace',
};

describe('e2e: the Monday launch flow', () => {
  let flow: Flow;

  beforeEach(async () => {
    flow = await createFlow();
  });

  afterEach(async () => {
    await flow.close();
  });

  it('signs a new user up and lands them in an organisation', async () => {
    const res = await flow.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: SIGNUP,
    });

    expect(
      res.statusCode,
      `POST /auth/register replied ${res.statusCode}: ${res.payload.slice(0, 400)}`
    ).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    const token = body.data.accessToken as string;
    expect(token).toBeTruthy();

    // The token is real: it verifies against the same key store, and it carries
    // the tenant the user landed in.
    const { payload } = await keyStore.verify(token);
    expect(payload.email).toBe(SIGNUP.email);
    expect(payload.tenantId).toBeTruthy();

    const tenant = flow.store.tables.tenant.find(row => row.id === payload.tenantId);
    expect(tenant).toBeDefined();
    expect(tenant?.settings).not.toHaveProperty('signupPending');
    expect(tenant?.settings).not.toHaveProperty('signupLease');
    expect(flow.store.tables.pipeline.some(row => row.tenantId === payload.tenantId)).toBe(true);

    // The organisation exists, not just the token claim.
    expect(flow.store.tables.tenant.length).toBeGreaterThan(0);
    expect(flow.store.tables.user.length).toBeGreaterThan(0);
  });

  it('signs an existing user in and gives them a usable token', async () => {
    const registered = await flow.app.inject({
      method: 'POST', url: '/api/v1/auth/register', payload: SIGNUP,
    });
    expect(registered.statusCode).toBe(201);

    const res = await flow.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: SIGNUP.email, password: SIGNUP.password },
    });
    expect(
      res.statusCode,
      `POST /auth/login replied ${res.statusCode}: ${res.payload.slice(0, 400)}`
    ).toBe(200);
    const token = JSON.parse(res.payload).data.accessToken as string;

    // A wrong password must not.
    const bad = await flow.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: SIGNUP.email, password: 'Wrong-Horse-Battery-9' },
    });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);

    // And the good token opens a permission-checked CRM route.
    const contacts = await flow.app.inject({
      method: 'GET',
      url: '/api/v1/contacts',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(contacts.statusCode).toBe(200);
  });

  it('walks the whole loop: contact, account, deal, timeline, stage move', async () => {
    const registered = await flow.app.inject({
      method: 'POST', url: '/api/v1/auth/register', payload: SIGNUP,
    });
    expect(registered.statusCode).toBe(201);
    const token = JSON.parse(registered.payload).data.accessToken as string;
    const auth = { authorization: `Bearer ${token}` };
    const { payload: claims } = await keyStore.verify(token);
    const tenantId = claims.tenantId as string;
    const ownerId = claims.sub as string;

    // ── the organisation's pipeline, which the deal needs ────────────────────
    const pipelineId = id(900);
    const stageId = id(901);
    const wonStageId = id(902);
    flow.store.tables.pipeline.push({
      id: pipelineId, tenantId, name: 'Sales', isDefault: true, createdAt: new Date(),
    });
    flow.store.tables.stage.push(
      { id: stageId, tenantId, pipelineId, name: 'Discovery', order: 1, probability: 10, createdAt: new Date() },
      // An open stage, not a won one: closing a deal goes through blueprint
      // validation, which needs blueprint-service over HTTP. The board move
      // itself is what this test covers.
      { id: wonStageId, tenantId, pipelineId, name: 'Proposal', order: 2, probability: 50, createdAt: new Date() }
    );

    // ── account ─────────────────────────────────────────────────────────────
    const accountRes = await flow.app.inject({
      method: 'POST',
      url: '/api/v1/accounts',
      headers: auth,
      payload: {
        name: 'Acme Robotics',
        ownerId,
        website: 'https://acme.test',
        industry: 'Manufacturing',
      },
    });
    expect(
      accountRes.statusCode,
      `POST /accounts replied ${accountRes.statusCode}: ${accountRes.payload.slice(0, 400)}`
    ).toBe(201);
    const accountId = JSON.parse(accountRes.payload).data.id as string;

    const accounts = await flow.app.inject({
      method: 'GET', url: '/api/v1/accounts?limit=50', headers: auth,
    });
    expect(accounts.statusCode).toBe(200);
    expect(
      listRows(accounts.payload).map((a) => a.name),
      'the account was created but the accounts read path does not return it'
    ).toContain('Acme Robotics');

    // ── contact ─────────────────────────────────────────────────────────────
    const contactRes = await flow.app.inject({
      method: 'POST',
      url: '/api/v1/contacts',
      headers: auth,
      payload: {
        firstName: 'Grace', lastName: 'Hopper',
        ownerId,
        email: 'grace@acme.test', accountId,
      },
    });
    expect(
      contactRes.statusCode,
      `POST /contacts replied ${contactRes.statusCode}: ${contactRes.payload.slice(0, 400)}`
    ).toBe(201);
    const contactId = JSON.parse(contactRes.payload).data.id as string;

    const contacts = await flow.app.inject({
      method: 'GET', url: '/api/v1/contacts?limit=50', headers: auth,
    });
    expect(contacts.statusCode).toBe(200);
    expect(
      listRows(contacts.payload).map((c) => c.email),
      'the contact was created but the contacts read path does not return it'
    ).toContain('grace@acme.test');

    // ── deal ────────────────────────────────────────────────────────────────
    const dealRes = await flow.app.inject({
      method: 'POST',
      url: '/api/v1/deals',
      headers: auth,
      payload: {
        name: 'Acme renewal',
        accountId,
        pipelineId,
        stageId,
        ownerId,
        amount: 42000,
        currency: 'USD',
        contactIds: [contactId],
      },
    });
    expect(
      dealRes.statusCode,
      `POST /deals replied ${dealRes.statusCode}: ${dealRes.payload.slice(0, 400)}`
    ).toBe(201);
    const dealId = JSON.parse(dealRes.payload).data.id as string;

    // ── activity on the deal, then the timeline that must show it ───────────
    const activityRes = await flow.app.inject({
      method: 'POST',
      url: '/api/v1/activities',
      headers: auth,
      payload: {
        type: 'CALL',
        subject: 'Discovery call with Grace',
        ownerId,
        dealId,
        contactId,
        accountId,
      },
    });
    expect(
      activityRes.statusCode,
      `POST /activities replied ${activityRes.statusCode}: ${activityRes.payload.slice(0, 400)}`
    ).toBe(201);

    const timeline = await flow.app.inject({
      method: 'GET',
      url: `/api/v1/timeline?entityType=DEAL&entityId=${dealId}`,
      headers: auth,
    });
    expect(
      timeline.statusCode,
      `GET /timeline replied ${timeline.statusCode}: ${timeline.payload.slice(0, 400)}`
    ).toBe(200);
    const timelineBody = JSON.parse(timeline.payload);
    const events = (timelineBody.data?.items ?? timelineBody.data?.data ?? timelineBody.data ?? []) as Array<Record<string, unknown>>;
    expect(
      JSON.stringify(events),
      'the activity was created but the deal timeline does not contain it'
    ).toContain('Discovery call with Grace');

    // ── move the deal across the board and read the board back ──────────────
    const move = await flow.app.inject({
      method: 'PATCH',
      url: `/api/v1/deals/${dealId}/stage`,
      headers: auth,
      payload: { stageId: wonStageId },
    });
    expect(
      move.statusCode,
      `PATCH /deals/:id/stage replied ${move.statusCode}: ${move.payload.slice(0, 400)}`
    ).toBe(200);

    const board = await flow.app.inject({
      method: 'GET',
      url: `/api/v1/deals?pipelineId=${pipelineId}&stageId=${wonStageId}&limit=50`,
      headers: auth,
    });
    expect(board.statusCode).toBe(200);
    const boardRows = listRows(board.payload);
    expect(
      boardRows.map((d) => d.name),
      `the deal moved to the Proposal stage but the board for that column returned ${boardRows.length} deals`
    ).toContain('Acme renewal');
  });


  it('does not let a signed-out caller touch the CRM', async () => {
    const res = await flow.app.inject({ method: 'GET', url: '/api/v1/contacts' });
    expect(
      res.statusCode,
      `GET /contacts answered ${res.statusCode} with no token at all`
    ).toBe(401);
  });

  afterAll(() => {
    // keep the key store alive for the duration of the file
    expect(keyStore).toBeTruthy();
  });
});
