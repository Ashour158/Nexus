/**
 * Harness for the public-surface suites: the REAL route modules on a real Fastify
 * app, a real Prisma client, and a real PostgreSQL database reached as the
 * non-owner application role (`nexus_app`, NOSUPERUSER NOBYPASSRLS).
 *
 * WHY A BARE FASTIFY APP INSTEAD OF createService()
 * The suites are about what happens when an anonymous request reaches a handler
 * with no tenant, and when a JWT request reaches one with a tenant. That needs two
 * things from the platform bootstrap — the JWT preHandler and
 * tenantScopeMiddleware — and nothing else. The two hooks below are exactly that
 * pair, in the same order src/index.ts registers them.
 *
 * TWO CONNECTIONS, ON PURPOSE
 * `app` connects as the application role: every assertion about what a request can
 * see goes through it. `owner` connects as the database owner, which bypasses
 * policies, and is used only for setup, teardown and the negative control that
 * drops a pin.
 */

import Fastify, { type FastifyInstance, type preHandlerAsyncHookHandler } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { describe } from 'vitest';
import { createTenantScopedClient, globalErrorHandler, tenantScopeMiddleware } from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/portal-client/index.js';
import { createPortalService } from '../../services/portal.service.js';
import { createPortalAccountService } from '../../services/portal-account.service.js';
import { createPortalSelfServiceService } from '../../services/portal-selfservice.service.js';
import { registerPortalRoutes } from '../../routes/portal.routes.js';
import { registerPortalAccountRoutes } from '../../routes/portal-account.routes.js';
import { registerPortalSelfServiceRoutes } from '../../routes/portal-selfservice.routes.js';

/** The application role (RLS applies). */
export const PORTAL_APP_URL = process.env.NEXUS_TEST_PORTAL_APP_DATABASE_URL ?? '';
/** The database owner (RLS bypassed): setup, teardown, negative controls only. */
export const PORTAL_OWNER_URL = process.env.NEXUS_TEST_PORTAL_OWNER_DATABASE_URL ?? '';

export const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
export const TENANT_A = 'tenant-alpha';
export const TENANT_B = 'tenant-beta';

/** `describe` when a database is configured, `describe.skip` (with a reason) when not. */
export function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(
    `[public-surfaces] skipping "${name}": no database configured. Run scripts/verify-public-surfaces.sh`
  );
  describe.skip(name, fn);
}

export interface PortalTestApp {
  app: FastifyInstance;
  /** Application role. */
  prisma: PrismaClient;
  /** Owner role: bypasses policies. Setup and negative controls only. */
  owner: PrismaClient;
  close: () => Promise<void>;
}

export async function buildPortalApp(): Promise<PortalTestApp> {
  const prisma = new PrismaClient({ datasources: { db: { url: PORTAL_APP_URL } }, log: ['error'] });
  const owner = new PrismaClient({ datasources: { db: { url: PORTAL_OWNER_URL } }, log: ['error'] });
  // The same client src/index.ts builds: every query runs in a transaction that
  // binds app.current_tenant_id from the current scope.
  const scoped = createTenantScopedClient(prisma);

  const app = Fastify({ logger: false });
  await app.register(fastifyJwt, { secret: JWT_SECRET });

  // Same order as src/index.ts: verify the JWT (if any), then bind the tenant.
  app.addHook('preHandler', async (request) => {
    const auth = request.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return;
    try {
      (request as unknown as { user: unknown }).user = app.jwt.verify(auth.slice('Bearer '.length));
    } catch {
      // An invalid token is treated as anonymous; the route decides what that means.
    }
  });
  // Same cast as src/index.ts: the middleware's request type is narrower than
  // Fastify's request.user union, and the test harness registers it the way the app does.
  app.addHook('preHandler', tenantScopeMiddleware() as unknown as preHandlerAsyncHookHandler);
  app.setErrorHandler(globalErrorHandler);

  const portal = createPortalService(scoped as unknown as PrismaClient, prisma, null);
  const account = createPortalAccountService(scoped as unknown as PrismaClient, prisma);
  const selfService = createPortalSelfServiceService(scoped as unknown as PrismaClient, null);

  await registerPortalRoutes(app, portal);
  await registerPortalAccountRoutes(app, account);
  await registerPortalSelfServiceRoutes(app, selfService);
  await app.ready();

  return {
    app,
    prisma,
    owner,
    close: async () => {
      await app.close();
      await prisma.$disconnect();
      await owner.$disconnect();
    },
  };
}

/** A JWT shaped the way auth-service signs one. */
export function jwtFor(app: FastifyInstance, tenantId: string, permissions: string[]): string {
  return app.jwt.sign({
    sub: 'user-1',
    tenantId,
    email: 'agent@example.com',
    roles: ['ADMIN'],
    permissions,
  });
}

/** Empty every table these suites touch. Owner connection: TRUNCATE is not tenant-scoped. */
export async function resetPortalDb(owner: PrismaClient): Promise<void> {
  await owner.$executeRawUnsafe(
    'TRUNCATE TABLE "PortalCaseComment", "PortalCase", "PortalDealRegistration", "PortalShare", "PortalAuditLog", "PortalToken", "PortalUser", "PortalBranding" RESTART IDENTITY CASCADE'
  );
}

/**
 * Read the value of a transaction-local setting as the application role. Used to
 * prove what the policies admit with the setting absent, empty, wrong and right.
 */
export async function rowsVisibleWithSetting(
  prisma: PrismaClient,
  setting: string,
  value: string | null,
  query: string
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    if (value !== null) {
      await tx.$queryRawUnsafe('SELECT set_config($1, $2, true)', setting, value);
    }
    const rows = await tx.$queryRawUnsafe<Array<{ count: bigint }>>(query);
    return Number(rows[0]?.count ?? 0);
  });
}
