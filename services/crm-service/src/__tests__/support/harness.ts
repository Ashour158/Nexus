/**
 * Test harness for the enrichment suite.
 *
 * The suite drives a real PostgreSQL database with the real Prisma client,
 * because the behaviour under test is "did this column change, and what does the
 * job row say about it". A mock would prove neither. It skips itself, loudly,
 * when no database URL is configured; `scripts/verify-service-depth.sh` creates
 * the database, applies the schema and exports the URL.
 *
 * IMPORTS: only packages this service declares. `describe` comes from `vitest`
 * rather than relying on ambient globals, and the JWT signer is typed locally
 * instead of importing `@fastify/jwt`. That plugin is declared by ticket-service
 * and knowledge-service but NOT by this one, so importing it here resolved from a
 * sibling's hoist on a developer machine and failed on a clean tree with
 * TS2307. A test helper is not a reason to add a dependency.
 */

import type { FastifyInstance } from 'fastify';
import { describe } from 'vitest';

export const CRM_DB_URL =
  process.env.NEXUS_TEST_CRM_DATABASE_URL ?? process.env.CRM_DATABASE_URL ?? '';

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

process.env.AUDIT_TRAIL = process.env.AUDIT_TRAIL ?? 'off';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';

export const TENANT_A = 'tenant-alpha';
export const TENANT_B = 'tenant-beta';

export const ADMIN_PERMISSIONS = [
  'contacts:read',
  'contacts:create',
  'contacts:update',
  'accounts:read',
  'accounts:update',
  'settings:read',
  'settings:update',
  'deals:read',
  'deals:update',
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
    permissions: principal.permissions ?? ADMIN_PERMISSIONS,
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
