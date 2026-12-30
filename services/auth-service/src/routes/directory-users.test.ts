import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { DirectoryUserId } from '../lib/directory-user-id.js';
import { registerUsersRoutes } from './users.routes.js';
import { registerPermissionsRoutes } from './permissions.routes.js';
import { registerOrgRoutes } from './org.routes.js';

const worker = 'legacy_staff-87';
const manager = 'directory:lead_8';
const tenantId = 'allowed';
const root = '/api/v1/users/';
const url = root + worker;

async function fixture(permissions = ['users:read', 'users:update']) {
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  app.addHook('preHandler', async request => {
    Object.assign(request, {
      user: { tenantId, sub: 'owner', permissions, roles: [] },
      requestContext: { set: vi.fn() },
    });
  });
  const assignment = { tenantId, managerId: null as string | null, jobTitle: 'Sales' };
  const findFirst = vi.fn(async ({ where }: { where: { tenantId: string; id: string } }) => {
    if (where.tenantId !== tenantId) return null;
    if (where.id === manager) return { id: manager, firstName: 'Maya', lastName: 'Smith' };
    if (where.id !== worker) return null;
    return { id: worker, firstName: 'Ana', lastName: 'Ali', tenantId,
      passwordHash: 'hidden', bookingToken: 'hidden', keycloakId: 'hidden',
      userRoles: [{ role: { tenantId, name: 'Staff', permissions: ['leads:read:own'] } }],
      profile: assignment };
  });
  const update = vi.fn(async ({ data }) => {
    Object.assign(assignment, data.profile.upsert.update);
    return { id: worker, profile: assignment };
  });
  const parent = vi.fn().mockResolvedValue(null);
  const audit = vi.fn();
  const db = { user: { findFirst, update }, userProfile: { findFirst: parent }, auditLog: { create: audit } };
  await registerUsersRoutes(app, db as never, { log: vi.fn() } as never);
  await registerPermissionsRoutes(app, db as never);
  await registerOrgRoutes(app, db as never);
  const patch = (managerId: string | null, person = worker) => app.inject({
    method: 'PATCH', url: root + person + '/org', payload: { managerId }, headers: { 'x-tenant-id': 'foreign' },
  });
  return { app, patch, parent, findFirst, update, audit };
}

describe('imported directory principals', () => {
  it('accepts native, UUID and provider keys without normalizing case or whitespace', () => {
    for (const id of ['clw0000000000000000000000', '9498bb32-fd1c-4788-8ca6-b21dff158c6f', worker, manager, 'idp|a.b@example.test']) {
      expect(DirectoryUserId.parse(id)).toBe(id);
    }
    for (const id of ['', ' staff', 'staff ', 'bad\n', 'a/b', 'a\\b', '.', '..', 'a?b', 'a#b', 'a%2fb', 'a'.repeat(161)]) {
      expect(DirectoryUserId.safeParse(id).success).toBe(false);
    }
  });

  it('reads a tenant member, updates only the manager, then reloads and clears the assignment', async () => {
    const { app, patch, findFirst, update, audit } = await fixture();
    try {
      const result = await app.inject({ method: 'GET', url, headers: { 'x-tenant-id': 'foreign' } });
      expect(result.statusCode).toBe(200);
      expect(result.json().data.id).toBe(worker);
      expect(result.payload).not.toContain('hidden');
      expect((await app.inject(url + '/permissions')).json().data).toEqual(['leads:read:own']);
      expect(findFirst.mock.calls[0]?.[0]).toMatchObject({
        where: { id: worker, tenantId }, include: { userRoles: { where: { role: { tenantId } } } },
      });
      expect(findFirst.mock.calls[1]?.[0]).toMatchObject({
        where: { id: worker, tenantId }, select: { userRoles: { where: { role: { tenantId } } } },
      });
      expect((await patch(manager)).statusCode).toBe(200);
      expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: manager, tenantId, isActive: true, identitySyncPending: false },
      }));
      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id_tenantId: { id: worker, tenantId } },
        data: { profile: { upsert: { create: { tenantId, managerId: manager }, update: { managerId: manager } } } },
      }));
      expect(audit).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId, resourceId: worker, userId: 'owner' }) });
      expect((await app.inject(url + '/org')).json().data).toEqual({ managerId: manager, jobTitle: 'Sales' });
      expect((await patch(null)).statusCode).toBe(200);
      expect((await app.inject(url + '/org')).json().data.managerId).toBeNull();
    } finally { await app.close(); }
  });

  it('denies unauthorized requests before looking up any identity', async () => {
    const { app, patch, findFirst } = await fixture([]);
    try {
      for (const suffix of ['', '/permissions', '/org']) expect((await app.inject(url + suffix)).statusCode).toBe(403);
      expect((await patch(manager)).statusCode).toBe(403);
      expect(findFirst).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('refuses malformed references before accessing the database', async () => {
    const { app, patch, findFirst } = await fixture();
    try {
      for (const suffix of ['', '/permissions', '/org']) expect((await app.inject(root + 'bad%20id' + suffix)).statusCode).toBe(422);
      expect((await patch(manager, 'bad%20id')).statusCode).toBe(422);
      expect((await patch('../invalid')).statusCode).toBe(422);
      expect(findFirst).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('rejects foreign users and managers, self-reporting and circular assignments', async () => {
    const { app, patch, parent, update, audit } = await fixture();
    try {
      for (const suffix of ['', '/permissions', '/org']) expect((await app.inject(root + 'foreign-member' + suffix)).statusCode).toBe(404);
      expect((await patch(manager, 'foreign-member')).statusCode).toBe(404);
      expect((await patch('foreign-member')).statusCode).toBe(400);
      expect((await patch(worker)).statusCode).toBe(400);
      parent.mockResolvedValueOnce({ managerId: worker });
      expect((await patch(manager)).statusCode).toBe(400);
      expect(update).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
