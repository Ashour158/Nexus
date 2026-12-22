/**
 * Boot helpers for the core-loop walk.
 *
 * Four real services are booted in this process against four real PostgreSQL
 * databases: approval-service, finance-service, portal-service and crm-service. Each one gets
 * the bootstrap its own index.ts/server.ts gives it in production - the real
 * createService, the real route registration, the real Prisma clients, the real
 * consumer units. Nothing here re-implements a route or a handler.
 *
 * Two deliberate substitutions, both named where they are made:
 *
 *   1. THE BROKER. tests/e2e/vitest.config.ts aliases `kafkajs` to
 *      support/kafkajs-inprocess.ts. Producer, relay and consumers are the real
 *      ones; only the wire is in-process. See that file for what it does and
 *      does not prove.
 *
 *   2. ONE PROCESS, FOUR SERVICES. Each service reads its database URL from an
 *      environment variable at boot, and in production each has its own process.
 *      Here the variable is set immediately before the service that needs it is
 *      booted, and every Prisma client keeps the URL it was constructed with, so
 *      no service can reach another's database by accident. `dbUrlFor` is the
 *      single place a URL is chosen.
 *
 * Imports of @nexus/* go through the built dist paths rather than the bare
 * specifier: tests/ is not a workspace package, so it has no node_modules of its
 * own to resolve them from, and the root test gate builds packages before it
 * runs tests (see .github/workflows/ci.yml).
 */

import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { startRedisStub, type RedisStub } from './redis-stub.js';
import { PrismaClient as CrmClient } from '#prisma/crm';
import { PrismaClient as FinanceClient } from '#prisma/finance';
import { PrismaClient as ApprovalClient } from '../../../node_modules/.prisma/approval-client/index.js';

export const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
export const INTERNAL_SERVICE_TOKEN = 'e2e-internal-service-token';
export const TENANT_ID = 'tenant-core-loop';
import { ROLE_PERMISSIONS } from '../../../packages/service-utils/src/rbac.js';
export const FINANCE_ID = 'clh3q2x0b0003abcdefghijk4';
export const SETUP_ADMIN_ID = 'clh3q2x0b0002abcdefghijk3';
export const OWNER_ID = 'clh3q2x0b0000abcdefghijk1';
export const APPROVER_ID = 'clh3q2x0b0001abcdefghijk2';

const ADMIN_URL =
  process.env.NEXUS_E2E_ADMIN_DATABASE_URL ?? 'postgresql://postgres@127.0.0.1:55432/postgres';

export const DATABASES = {
  portal: swapDb(ADMIN_URL, 'nexus_e2e_portal'),
  crm: process.env.NEXUS_E2E_CRM_DATABASE_URL ?? swapDb(ADMIN_URL, 'nexus_e2e_crm'),
  finance: process.env.NEXUS_E2E_FINANCE_DATABASE_URL ?? swapDb(ADMIN_URL, 'nexus_e2e_finance'),
  approval: process.env.NEXUS_E2E_APPROVAL_DATABASE_URL ?? swapDb(ADMIN_URL, 'nexus_e2e_approval'),
};

function swapDb(adminUrl: string, name: string): string {
  return `${adminUrl.replace(/\/[^/]*$/, '')}/${name}`;
}

export interface ServiceUnderTest {
  name: string;
  app: FastifyInstance;
  prisma: any;
  close: () => Promise<void>;
}

export interface BootedServices {
  portal: ServiceUnderTest;
  crm: ServiceUnderTest;
  finance: ServiceUnderTest;
  approval: ServiceUnderTest;
  /**
   * Plain Prisma clients over the same four databases, used only for
   * assertions and for the outbox relay. Reads that the walk asserts on go
   * through the database, not through the service that wrote them, so a service
   * that reports success while writing nothing cannot pass.
   */
  clients: {
    crm: any;
    finance: any;
    approval: any;
  };
  /** The in-process Redis the services' cache layer talks to. */
  redis: RedisStub;
}

export function tokenFor(app: FastifyInstance, sub: string = OWNER_ID): string {
  const signer = (app as unknown as { jwt: { sign: (p: Record<string, unknown>) => string } }).jwt;
  const role = sub === SETUP_ADMIN_ID ? 'SUPER_ADMIN' : sub === APPROVER_ID ? 'SALES_MANAGER' :
    sub === FINANCE_ID ? 'FINANCE' : 'SALES_REP';
  return signer.sign({
    sub,
    tenantId: TENANT_ID,
    email: `${sub}@example.com`,
    roles: [role],
    permissions: ROLE_PERMISSIONS[role],
  });
}

export async function call(
  service: ServiceUnderTest,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  options: { body?: unknown; sub?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: any }> {
  const res = await service.app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${tokenFor(service.app, options.sub ?? OWNER_ID)}`,
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.headers ?? {}),
    },
    payload: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let body: any = res.payload;
  try {
    body = JSON.parse(res.payload);
  } catch {
    /* leave as text */
  }
  return { status: res.statusCode, body };
}

/**
 * Every table in the public schema except Prisma's own bookkeeping.
 *
 * This runs on a plain pg connection, not on a service's Prisma client. The
 * clients the services hand out are tenant-scoped now: a raw statement with no
 * tenant in scope is refused outright (packages/service-utils/src/tenant-scope.ts,
 * "$queryRawUnsafe ran with no tenant in scope"), and truncating the database
 * between tests is admin work that has no tenant to bind. Using the admin
 * connection keeps the refusal intact where it belongs - every request path -
 * instead of teaching the harness to reach around it.
 */
async function truncateAll(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`
    );
    if (rows.length === 0) return;
    const list = rows.map((r) => `"public"."${r.tablename}"`).join(', ');
    await client.query(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  } finally {
    await client.end();
  }
}

export async function resetDatabases(_services?: BootedServices): Promise<void> {
  await truncateAll(DATABASES.crm);
  await truncateAll(DATABASES.finance);
  await truncateAll(DATABASES.approval);
  await truncateAll(DATABASES.portal);
}

/**
 * The tenant binding each service's index.ts installs before its routes.
 *
 * finance-service/src/index.ts:57 and approval-service/src/index.ts:53 add this
 * hook, and a Fastify hook only reaches handlers registered after it, which is
 * why both files add it above their route registrations. The harness boots the
 * same createService and the same route modules, so it has to install the same
 * hook in the same place: without it every tenant-scoped query in these two
 * services refuses with "ran with no tenant in scope" and the route answers 500.
 * crm-service needs none here because the harness boots it through its own
 * buildServer(), which already includes the hook.
 */
function bindRequestTenant(
  app: FastifyInstance,
  enterTenantScope: (ctx: { tenantId: string; userId?: string }) => void
): void {
  app.addHook('preHandler', async (request) => {
    const user = (request as unknown as { user?: { tenantId?: string; sub?: string } }).user;
    if (user?.tenantId) enterTenantScope({ tenantId: user.tenantId, userId: user.sub });
  });
}

async function bootApproval(): Promise<ServiceUnderTest> {
  process.env.APPROVAL_DATABASE_URL = DATABASES.approval;
  const { createService, enterTenantScope, globalErrorHandler } = await import(
    '../../../packages/service-utils/dist/index.js'
  );
  const { NexusProducer } = await import('../../../packages/kafka/dist/index.js');
  const { getPrisma } = await import('../../../services/approval-service/src/prisma.js');
  const { registerPoliciesRoutes } = await import(
    '../../../services/approval-service/src/routes/policies.routes.js'
  );
  const { registerRequestsRoutes } = await import(
    '../../../services/approval-service/src/routes/requests.routes.js'
  );
  const { registerInternalApprovalRoutes } = await import(
    '../../../services/approval-service/src/routes/internal.routes.js'
  );

  const app = await createService({
    name: 'approval-service',
    port: 0,
    jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'],
  });
  app.setErrorHandler(globalErrorHandler);
  bindRequestTenant(app, enterTenantScope);
  const prisma = getPrisma();
  const producer = new NexusProducer('approval-service');
  await registerPoliciesRoutes(app, prisma);
  await registerRequestsRoutes(app, prisma, producer as any);
  await registerInternalApprovalRoutes(app, prisma, producer as any);
  await app.ready();
  // finance-service reaches approval-service over real HTTP on the internal
  // surface (APPROVAL_SERVICE_URL), so this one has to listen, not just inject.
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  process.env.APPROVAL_SERVICE_URL = `http://127.0.0.1:${port}`;
  return {
    name: 'approval-service',
    app,
    prisma,
    close: async () => {
      await app.close();
      await prisma.$disconnect();
    },
  };
}

async function bootFinance(): Promise<ServiceUnderTest> {
  process.env.DATABASE_URL = DATABASES.finance;
  const { createService, enterTenantScope, globalErrorHandler } = await import(
    '../../../packages/service-utils/dist/index.js'
  );
  const { NexusProducer } = await import('../../../packages/kafka/dist/index.js');
  const { createFinancePrisma } = await import('../../../services/finance-service/src/prisma.js');
  const { registerAllRoutes } = await import('../../../services/finance-service/src/routes/index.js');

  const app = await createService({
    name: 'finance-service',
    port: 0,
    jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'],
  });
  app.setErrorHandler(globalErrorHandler);
  bindRequestTenant(app, enterTenantScope);
  const prisma = createFinancePrisma();
  const producer = new NexusProducer('finance-service');
  const { startApprovalConsumer } = await import('../../../services/finance-service/src/consumers/approval.consumer.js');
  const decisions = await startApprovalConsumer(prisma, app.log);
  await registerAllRoutes(app, prisma as any, producer as any);
  await app.ready();
  process.env.FINANCE_SERVICE_URL = await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    name: 'finance-service',
    app,
    prisma,
    close: async () => {
      await app.close();
      await decisions.disconnect();
      await (prisma as any).$disconnect();
    },
  };
}

async function bootCrm(): Promise<ServiceUnderTest> {
  process.env.DATABASE_URL = DATABASES.crm;
  const { buildServer } = await import('../../../services/crm-service/src/server.js');
  const { app } = await buildServer();
  await app.ready();
  return {
    name: 'crm-service',
    app,
    prisma: undefined,
    close: async () => {
      await app.close();
    },
  };
}

/**
 * Boot order is deliberate. approval-service and finance-service are booted
 * before crm-service because crm-service's Prisma extension publishes through
 * the outbox and its consumers start immediately; nothing in the walk depends on
 * that order, but a stable order keeps a failure reproducible.
 */
async function bootPortal(): Promise<ServiceUnderTest> {
  process.env.PORTAL_DATABASE_URL = DATABASES.portal;
  const { createService, enterTenantScope, globalErrorHandler } = await import('../../../packages/service-utils/dist/index.js');
  const { getPrisma, getScopedPrisma } = await import('../../../services/portal-service/src/prisma.js');
  const { createPortalService } = await import('../../../services/portal-service/src/services/portal.service.js');
  const { registerPortalRoutes } = await import('../../../services/portal-service/src/routes/portal.routes.js');
  const { NexusProducer } = await import('../../../packages/kafka/dist/index.js');
  const app = await createService({
    name: 'portal-service', port: 0, jwtSecret: JWT_SECRET,
    corsOrigins: ['http://localhost:3000'], publicPrefixes: ['/portal/'],
  });
  app.setErrorHandler(globalErrorHandler);
  bindRequestTenant(app, enterTenantScope);
  const prisma = getPrisma();
  const producer = new NexusProducer('portal-service');
  await registerPortalRoutes(app, createPortalService(getScopedPrisma(), prisma, producer as any));
  await app.ready();
  return { name: 'portal-service', app, prisma, close: async () => {
    await app.close();
    await producer.disconnect();
    await prisma.$disconnect();
  } };
}

export async function bootAll(): Promise<BootedServices> {
  // Before anything boots: the cache layer reads REDIS_URL when its first
  // command is issued, and a cache with nowhere to connect leaks transactions.
  const redis = await startRedisStub();
  process.env.REDIS_URL = redis.url;
  const clients = {
    crm: new CrmClient({ datasources: { db: { url: DATABASES.crm } }, log: ['error'] }),
    finance: new FinanceClient({ datasources: { db: { url: DATABASES.finance } }, log: ['error'] }),
    // The assertion client for approval-service, deliberately NOT the service's
    // own client: that one is tenant-scoped and refuses a query with no tenant
    // in scope, which is the behaviour under test and not something the
    // assertions should have to work around. These clients exist so a read in a
    // test proves the row is in the database, independently of the service.
    approval: new ApprovalClient({ datasources: { db: { url: DATABASES.approval } }, log: ['error'] }),
  };
  const approval = await bootApproval();
  const finance = await bootFinance();
  const crm = await bootCrm();
  const portal = await bootPortal();
  return { approval, finance, crm, portal, clients, redis };
}

export async function closeAll(services: BootedServices | undefined): Promise<void> {
  if (!services) return;
  await services.portal.close();
  await services.crm.close();
  await services.finance.close();
  await services.approval.close();
  await services.clients.crm.$disconnect();
  await services.clients.finance.$disconnect();
  await services.clients.approval.$disconnect();
  await services.redis.close();
}
