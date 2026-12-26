import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@nexus/service-utils';
import { registerAuditRoutes } from './audit.routes.js';
import { registerExportRoutes } from './export.routes.js';
import { registerRecycleRoutes } from './recycle.routes.js';

// Exercise real permission handlers independently of the opt-in service URL tests.
// Supply the principal normally attached by the JWT plugin.
async function fixture() {
  const app = Fastify();
  const principal = { tenantId: 'workspace', sub: 'reader', permissions: [] as string[] };
  let authenticated = false;
  app.addHook('onRequest', async request => {
    if (authenticated) Object.assign(request, { user: principal });
  });
  const db = {
    fieldAuditLog: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
    recycleBinItem: {
      findMany: vi.fn().mockResolvedValue([{ recordSnapshot: { name: 'Buyer', internalNote: 'private' } }]),
      count: vi.fn().mockResolvedValue(1),
    },
  };
  await registerAuditRoutes(app, db as never);
  await registerExportRoutes(app, db as never);
  await registerRecycleRoutes(app, db as never);
  return {
    app, db,
    signIn(...permissions: string[]) {
      authenticated = true;
      principal.permissions = permissions;
    },
  };
}

const id = 'clp3j12wx0000abcd01234567';
const routes = [
  ['GET', '/api/v1/audit/contact/c1', PERMISSIONS.DATA.READ],
  ['POST', '/api/v1/audit', PERMISSIONS.DATA.UPDATE],
  ['POST', '/api/v1/export', PERMISSIONS.DATA.EXPORT],
  ['POST', '/api/v1/export/contact', PERMISSIONS.DATA.EXPORT],
  ['GET', '/api/v1/recycle', PERMISSIONS.DATA.READ],
  ['POST', '/api/v1/recycle', PERMISSIONS.DATA.READ],
  ['POST', `/api/v1/recycle/${id}/restore`, PERMISSIONS.DATA.READ],
  ['DELETE', `/api/v1/recycle/${id}`, PERMISSIONS.DATA.ADMIN],
  ['DELETE', '/api/v1/recycle/purge-expired', PERMISSIONS.DATA.ADMIN],
] as const;

it.each(routes)('%s %s checks %s before processing input', async (method, url, permission) => {
  const { app, signIn } = await fixture();
  try {
    const send = () => app.inject({ method, url });
    const anonymous = await send();
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('UNAUTHORIZED');
    signIn();
    const denied = await send();
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining(permission) });
    if (permission !== PERMISSIONS.DATA.READ) {
      signIn(PERMISSIONS.DATA.READ);
      expect((await send()).statusCode).toBe(403);
    }
  } finally {
    await app.close();
  }
});

it('allows scoped reads without exposing private recycle snapshot fields', async () => {
  const { app, db, signIn } = await fixture();
  try {
    signIn(PERMISSIONS.DATA.READ);
    const audit = await app.inject('/api/v1/audit/contact/c1?page=2&limit=5');
    expect(audit.statusCode).toBe(200);
    expect(db.fieldAuditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: 'workspace', module: 'contact', recordId: 'c1' }, skip: 5, take: 5,
    }));
    const recycle = await app.inject('/api/v1/recycle?module=contact');
    expect(recycle.statusCode).toBe(200);
    expect(recycle.json().data.data).toEqual([{ recordSnapshot: { name: 'Buyer' } }]);
    const where = expect.objectContaining({
      tenantId: 'workspace', module: 'contact', recordSnapshot: { path: ['ownerId'], equals: 'reader' },
    });
    expect(db.recycleBinItem.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(db.recycleBinItem.count).toHaveBeenCalledWith({ where });
  } finally {
    await app.close();
  }
});
