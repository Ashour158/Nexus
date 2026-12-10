/**
 * Test harness for the service-depth suites.
 *
 * These tests are only meaningful against a real PostgreSQL database with the
 * real Prisma client, so they are skipped (loudly) when no database URL is
 * configured. `scripts/verify-service-depth.sh` creates the databases, applies
 * the migrations and exports the URLs, so the whole thing is one command:
 *
 *   scripts/verify-service-depth.sh
 *
 * Every suite drives the real Fastify app through `app.inject()`: a JWT signed
 * with the service secret, the same `createService` bootstrap production uses
 * (JWT preHandler, central route authorization, audit trail, body guards), the
 * real route registration, the real Prisma client, and real SQL. Nothing here
 * mocks the thing under test.
 *
 * IMPORTS: only packages this service declares. `describe` comes from `vitest`
 * rather than relying on ambient globals (this package's tsconfig does not load
 * them), and the JWT signer is typed locally instead of importing
 * `@fastify/jwt`, because resolving a package that is merely hoisted from a
 * sibling service works on a developer machine and fails on a clean tree.
 */

import type { FastifyInstance } from 'fastify';
import { describe } from 'vitest';

export const TICKET_DB_URL =
  process.env.NEXUS_TEST_TICKET_DATABASE_URL ?? process.env.TICKET_DATABASE_URL ?? '';
export const KNOWLEDGE_DB_URL =
  process.env.NEXUS_TEST_KNOWLEDGE_DATABASE_URL ?? process.env.KNOWLEDGE_DATABASE_URL ?? '';
export const CRM_DB_URL = process.env.NEXUS_TEST_CRM_DATABASE_URL ?? process.env.CRM_DATABASE_URL ?? '';

/** `describe` when a database is configured, `describe.skip` (with a reason) when not. */
export function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(
    `[service-depth] skipping "${name}": no database configured. Run scripts/verify-service-depth.sh`
  );
  describe.skip(name, fn);
}

export const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';

// The audit trail publishes to Kafka. There is no broker in the test
// environment, and its retries would drown the suite in connection errors while
// testing nothing that this slice owns (audit has its own suite).
process.env.AUDIT_TRAIL = process.env.AUDIT_TRAIL ?? 'off';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';

export const TENANT_A = 'tenant-alpha';
export const TENANT_B = 'tenant-beta';

export const ALL_TICKET_PERMISSIONS = [
  'tickets:read',
  'tickets:create',
  'tickets:update',
  'tickets:delete',
  'tickets:assign',
  'settings:read',
  'settings:update',
  'knowledge:read',
  'knowledge:manage',
];

export interface Principal {
  sub?: string;
  tenantId?: string;
  roles?: string[];
  permissions?: string[];
}

/**
 * The slice of `app.jwt` this harness uses. `createService` registers
 * `@fastify/jwt`, but the harness deliberately does not import the plugin's
 * types: that import is a dependency the service would have to declare, and a
 * test helper is not a reason to add one.
 */
function signer(app: FastifyInstance): { sign: (payload: Record<string, unknown>) => string } {
  return (app as unknown as { jwt: { sign: (payload: Record<string, unknown>) => string } }).jwt;
}

/** Sign a token the way auth-service would: claims carry the resolved permissions. */
export function tokenFor(app: FastifyInstance, principal: Principal = {}): string {
  return signer(app).sign({
    sub: principal.sub ?? 'user-1',
    tenantId: principal.tenantId ?? TENANT_A,
    email: 'agent@example.com',
    roles: principal.roles ?? ['ADMIN'],
    permissions: principal.permissions ?? ALL_TICKET_PERMISSIONS,
  });
}

export function authHeader(app: FastifyInstance, principal: Principal = {}): Record<string, string> {
  return { authorization: `Bearer ${tokenFor(app, principal)}` };
}

/**
 * Minimal NexusProducer stand-in. The services only ever call `.publish(topic,
 * event)` fire-and-forget, so the double records the calls for assertions.
 */
export function fakeProducer() {
  const published: Array<{ topic: string; event: any }> = [];
  return {
    published,
    async connect() {},
    async disconnect() {},
    async publish(topic: string, event: any) {
      published.push({ topic, event });
      return { ok: true };
    },
    /** Every event of one type, in publish order. */
    eventsOfType(type: string) {
      return published.filter((entry) => entry.event?.type === type).map((entry) => entry.event);
    },
  };
}
