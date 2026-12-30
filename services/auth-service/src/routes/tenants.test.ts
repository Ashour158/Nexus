import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createTenantScopedClient, requestTenantScopeHook } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/auth-client/index.js';
import type { AuthPrisma } from '../prisma.js';
import { registerTenantsRoutes } from './tenants.js';

const endpoint = '/api/v1/tenants/me/onboarding';
async function fixture(db: AuthPrisma, tenantId: string, sub: string, permissions: string[]) {
  const app = Fastify();
  app.addHook('onRequest', async req => {
    Object.assign(req, { user: { sub, tenantId, permissions } });
  });
  app.addHook('preHandler', requestTenantScopeHook());
  await registerTenantsRoutes(app, db);
  const patch = (payload: object, url = endpoint) => app.inject({ method: 'PATCH', url, payload });
  return { app, patch };
}

describe('Setup permissions', () => {
  it('persists setup dismissal for just the signed-in admin without completing the workspace', async () => {
    let settings = {};
    const db = {
      user: { findFirst: vi.fn().mockResolvedValue({ id: 'first' }) },
      tenant: { findUnique: async () => ({settings}), update: async ({data}: {data: {settings: object}}) => {settings=data.settings;} },
      $queryRaw: async () => [{settings}],
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
      auditLog: { create: vi.fn() },
    };
    const first = await fixture(db as never,'alpha','first',['settings:update']);
    const second = await fixture(db as never,'alpha','second',['settings:update']);
    try {
      expect((await first.patch({dismiss:true})).statusCode).toBe(200);
      expect((await first.app.inject(endpoint)).json().data).toMatchObject({dismissed:true,completed:false});
      expect((await second.app.inject(endpoint)).json().data.dismissed).toBeUndefined();
    } finally { await first.app.close(); await second.app.close(); }
  });
  it('limits reps to read, importers to marking an import, and protects workspace settings', async () => {
    let settings: Record<string, unknown> = { unrelated: 'private' };
    const permissions: string[] = [];
    const db = {
      user: { findFirst: vi.fn().mockResolvedValue({ id: 'user' }) },
      tenant: {
        findUnique: async () => ({ settings }),
        update: async ({ data }: { data: { settings: Record<string, unknown> } }) => {
          settings = data.settings;
          return { settings };
        },
      },
      $queryRaw: async () => [{ settings }],
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
      auditLog: { create: vi.fn() },
    };
    const { app, patch } = await fixture(db as never, 'alpha', 'user', permissions);
    try {
      const read = await app.inject({ method: 'GET', url: endpoint });
      expect(read.json().data).toMatchObject({ completed: false, initialized: false, canManage: false });
      expect(read.json().data).not.toHaveProperty('unrelated');
      expect((await app.inject({ method: 'GET', url: endpoint, headers: { 'x-tenant-id': 'other' } })).statusCode).toBe(409);
      expect((await patch({ completed: true })).statusCode).toBe(403);
      permissions.push('data:import');
      expect((await patch({ steps: { import: false } })).statusCode).toBe(403);
      expect((await patch({ steps: { import: true, done: true } })).statusCode).toBe(403);
      expect((await patch({ steps: { import: true } })).statusCode).toBe(200);
      expect(settings).toMatchObject({ unrelated: 'private', onboarding: { steps: { import: true } } });
      permissions.push('settings:update');
      expect((await patch({ steps: { invalid: true } })).statusCode).toBe(400);
      expect((await patch({ steps: { profile: true }, completed: true })).statusCode).toBe(200);
      expect((await patch({ completed: false }, endpoint + '?seed=1')).json().data.completed).toBe(true);
      expect((await patch({ settings: { theme: 'green', onboarding: {} } }, '/api/v1/tenants/me')).statusCode).toBe(200);
      expect(settings).toMatchObject({ theme: 'green', onboarding: { completed: true, steps: { import: true, profile: true } } });
      expect(db.auditLog.create).toHaveBeenCalledTimes(3);
      const url = '/api/v1/tenants/me/workspace';
      const change = { customization: { termDeals: 'Opportunities' }, revision: 0 };
      expect((await patch(change, url)).statusCode).toBe(200);
      expect((await patch(change, url)).statusCode).toBe(409);
      expect((await patch({ settings: { workspace: { forged: true } } }, '/api/v1/tenants/me')).statusCode).toBe(200);
      permissions.length = 0;
      expect((await patch(change, url)).statusCode).toBe(403);
      const context = () => app.inject({ method: 'GET', url: '/api/v1/me/session-context' });
      db.user.findFirst.mockResolvedValueOnce({ id: 'user', email: 'user@example.test', secret: 'omit' });
      const restored = await context();
      expect(restored.headers['cache-control']).toContain('no-store');
      expect(restored.json()).toEqual({ data: {
        userId: 'user', tenantId: 'alpha', email: 'user@example.test', roles: [], permissions: [],
      } });
      expect(db.user.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
        where: { id: 'user', tenantId: 'alpha', isActive: true, tenant: { isActive: true } },
      }));
      db.user.findFirst.mockResolvedValueOnce(null);
      expect((await context()).statusCode).toBe(403);
      const nav = await app.inject({ method: 'GET', url: '/api/v1/me/workspace-navigation' });
      expect(nav.json()).toEqual({ data: change.customization });
      expect(nav.headers['cache-control']).toBe('no-store');
      db.user.findFirst.mockResolvedValueOnce(null);
      const denied = await app.inject({ method: 'GET', url: '/api/v1/me/workspace-navigation' });
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toEqual({ success: false });
      expect(settings).toMatchObject({ workspace: { revision: 1, updatedBy: 'user' } });
      db.user.findFirst.mockResolvedValueOnce(null);
      expect((await patch({ completed: false })).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

const qa = process.env.QA_AUTH_DATABASE_URL;
describe.skipIf(!qa)('Setup concurrency on local QA PostgreSQL', () => {
  it('merges writes from independent API workers alongside a settings replacement', async () => {
    const url = new URL(qa!);
    if (!['postgresql:', 'postgres:'].includes(url.protocol) || url.hostname !== '127.0.0.1' ||
        !['55381','57937'].includes(url.port) || url.pathname !== '/qa_r9_auth' || url.search || url.hash) {
      throw new Error('Only the isolated QA auth database is supported.');
    }
    const options = { datasources: { db: { url: qa! } } };
    const first = new PrismaClient(options);
    const second = new PrismaClient(options);
    const label = 'qa-setup-' + randomUUID();
    const tenant = await first.tenant.create({ data: { name: label, slug: label } });
    try {
      const member = await first.user.create({ data: {
        tenantId: tenant.id, keycloakId: label, email: label + '@example.test', firstName: 'QA', lastName: 'Setup',
      } });
      const worker = (client: PrismaClient) => fixture(createTenantScopedClient(client) as unknown as AuthPrisma,
        tenant.id, member.id, ['settings:update']);
      const a = await worker(first), b = await worker(second);
      try {
        const writes = await Promise.all([
          a.patch({ steps: { team: true } }), b.patch({ steps: { pipeline: true } }),
          a.patch({ steps: { profile: true } }), b.patch({ steps: { import: true } }),
          b.patch({ settings: { theme: 'green' } }, '/api/v1/tenants/me'),
        ]);
        expect(writes.map(r => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
        const read = await b.app.inject({ method: 'GET', url: endpoint });
        expect(read.json().data.steps).toEqual({ profile: true, team: true, pipeline: true, import: true });
        expect((await first.tenant.findUniqueOrThrow({ where: { id: tenant.id } })).settings).toMatchObject({ theme: 'green' });
        expect(await first.auditLog.count({ where: { tenantId: tenant.id } })).toBe(5);
      } finally {
        await Promise.all([a.app.close(), b.app.close()]);
      }
    } finally {
      // The migrated schema enforces append-only history. Keep this unique
      // fixture with its audit trail until the isolated QA database is retired.
      await Promise.all([first.$disconnect(), second.$disconnect()]);
    }
  }, 30000);
});
