import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { ROLE_PERMISSIONS } from '@nexus/service-utils';
import { runWithTenant } from '@nexus/service-utils/request-context';
import { registerApiTokenRoutes } from '../routes/api-tokens.routes.js';
import { createInMemoryApiTokenStore, type ApiTokenStore } from '../api-tokens/store.js';

/**
 * Who may manage tokens.
 *
 * The screen is useless if a non-admin sees an empty table instead of a refusal:
 * an empty list reads as "no tokens yet", which is a different and wrong answer.
 * So the management routes are driven with three principals: an admin (granted
 * integrations:* through the ADMIN role), a user with read only, and a user with
 * no integrations permission at all.
 */

const TENANT = 'tenant_1';

async function appWith(permissions: string[]) {
  const app = Fastify();
  const store: ApiTokenStore = createInMemoryApiTokenStore();
  app.decorateRequest('user', null, []);
  app.addHook('preHandler', async (request) => {
    (request as unknown as { user: unknown }).user = {
      sub: 'user_1',
      tenantId: TENANT,
      permissions,
    };
  });
  await registerApiTokenRoutes(app, store);
  await app.ready();
  return { app, store };
}

/** The routes read the tenant from the request context, not from the JWT body. */
function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant(TENANT, fn);
}

const BODY = { name: 'ERP sync', scopes: ['quotes:read'] };

describe('token management permissions', () => {
  it('lets the ADMIN role manage tokens, because it holds integrations:*', () => {
    expect(ROLE_PERMISSIONS.ADMIN).toContain('integrations:*');
    expect(ROLE_PERMISSIONS.SUPER_ADMIN).toContain('*');
  });

  it('serves the BFF route with the same tenant and management checks', async () => {
    const url = '/api/v1/integrations/api-tokens';
    const { app } = await appWith(['integrations:read']);
    await asTenant(async () => {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url, payload: BODY })).statusCode).toBe(403);
    });
    await app.close();
    const denied = await appWith([]);
    await asTenant(async () => {
      expect((await denied.app.inject({ method: 'GET', url })).statusCode).toBe(403);
    });
    await denied.app.close();
  });

  it('lets an admin create, list, rotate and revoke', async () => {
    const { app } = await appWith(ROLE_PERMISSIONS.ADMIN);
    await asTenant(async () => {
      const created = await app.inject({ method: 'POST', url: '/integrations/api-tokens', payload: BODY });
      expect(created.statusCode).toBe(201);
      const body = created.json();
      const id = body.data.id as string;
      expect(body.token).toMatch(/^nx_live_/);
      // The plaintext is returned once and must not leak into the record itself.
      expect(JSON.stringify(body.data)).not.toContain(body.token);

      const list = await app.inject({ method: 'GET', url: '/integrations/api-tokens' });
      expect(list.statusCode).toBe(200);
      expect(list.json().data).toHaveLength(1);

      const rotated = await app.inject({
        method: 'POST',
        url: '/integrations/api-tokens/' + id + '/rotate',
        payload: { graceSeconds: 0 },
      });
      expect(rotated.statusCode).toBe(200);
      expect(rotated.json().data.token).toMatch(/^nx_live_/);
      expect(rotated.json().data.previous.id).toBe(id);

      const revoked = await app.inject({ method: 'DELETE', url: '/integrations/api-tokens/' + id });
      expect(revoked.statusCode).toBe(200);
    });
    await app.close();
  });

  it('lets a read-only user look, and refuses every write', async () => {
    const { app } = await appWith(['integrations:read']);
    await asTenant(async () => {
      const list = await app.inject({ method: 'GET', url: '/integrations/api-tokens' });
      expect(list.statusCode).toBe(200);

      const created = await app.inject({ method: 'POST', url: '/integrations/api-tokens', payload: BODY });
      expect(created.statusCode).toBe(403);
      expect(created.json().error.message).toContain('integrations:manage');

      const rotate = await app.inject({
        method: 'POST',
        url: '/integrations/api-tokens/tok_1/rotate',
        payload: {},
      });
      expect(rotate.statusCode).toBe(403);

      const revoke = await app.inject({ method: 'DELETE', url: '/integrations/api-tokens/tok_1' });
      expect(revoke.statusCode).toBe(403);
    });
    await app.close();
  });

  it('refuses a user with no integrations permission outright, not with an empty table', async () => {
    const { app } = await appWith(['quotes:read']);
    await asTenant(async () => {
      const list = await app.inject({ method: 'GET', url: '/integrations/api-tokens' });
      expect(list.statusCode).toBe(403);
      expect(list.json().error.code).toBe('FORBIDDEN');
      expect(list.json().data).toBeUndefined();
    });
    await app.close();
  });

  it('refuses an unauthenticated caller with 401', async () => {
    const app = Fastify();
    await registerApiTokenRoutes(app, createInMemoryApiTokenStore());
    const res = await app.inject({ method: 'GET', url: '/integrations/api-tokens' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
