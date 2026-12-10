/**
 * Test harness for the knowledge-base depth suite.
 *
 * These tests are only meaningful against a real PostgreSQL database with the
 * real Prisma client (the search path is SQL: `to_tsvector`, `ts_headline`,
 * `ILIKE`), so they skip themselves, loudly, when no database URL is set.
 * `scripts/verify-service-depth.sh` creates the databases, applies the schema
 * and exports the URLs.
 *
 * IMPORTS: only packages this service declares. `describe` comes from `vitest`
 * rather than relying on ambient globals, and the JWT signer is typed locally
 * instead of importing `@fastify/jwt`: resolving a package that is merely
 * hoisted from a sibling service works on a developer machine and fails on a
 * clean tree.
 */

import type { FastifyInstance } from 'fastify';
import { describe } from 'vitest';

export const KB_DB_URL =
  process.env.NEXUS_TEST_KNOWLEDGE_DATABASE_URL ?? process.env.KNOWLEDGE_DATABASE_URL ?? '';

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
export const INTERNAL_SERVICE_TOKEN = 'test-internal-service-token';

// Kafka is not part of this slice and there is no broker in the test
// environment; keep its connection errors and the request log out of the suite
// output so a real failure is visible.
process.env.AUDIT_TRAIL = process.env.AUDIT_TRAIL ?? 'off';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';
process.env.INTERNAL_SERVICE_TOKEN = INTERNAL_SERVICE_TOKEN;

export const TENANT_A = 'tenant-alpha';
export const TENANT_B = 'tenant-beta';

export const KB_ADMIN_PERMISSIONS = [
  'knowledge:read',
  'knowledge:manage',
  'tickets:read',
  'tickets:update',
  'settings:read',
  'settings:update',
];

export interface Principal {
  sub?: string;
  tenantId?: string;
  roles?: string[];
  permissions?: string[];
}

/** The slice of `app.jwt` this harness uses; see the IMPORTS note above. */
function signer(app: FastifyInstance): { sign: (payload: Record<string, unknown>) => string } {
  return (app as unknown as { jwt: { sign: (payload: Record<string, unknown>) => string } }).jwt;
}

export function tokenFor(app: FastifyInstance, principal: Principal = {}): string {
  return signer(app).sign({
    sub: principal.sub ?? 'user-1',
    tenantId: principal.tenantId ?? TENANT_A,
    email: 'agent@example.com',
    roles: principal.roles ?? ['ADMIN'],
    permissions: principal.permissions ?? KB_ADMIN_PERMISSIONS,
  });
}

export function authHeader(app: FastifyInstance, principal: Principal = {}): Record<string, string> {
  return { authorization: `Bearer ${tokenFor(app, principal)}` };
}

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
  };
}
