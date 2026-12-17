// @vitest-environment node
import { afterEach, it, vi, expect } from 'vitest';
import { NextRequest } from 'next/server';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GET, PUT } from './route';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('keeps a new invitee independent from workspace setup and verifies their own follow-up', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-onboarding-'));
  const cwd = vi.spyOn(process,'cwd').mockReturnValue(root);
  try {
    let id = 'admin';
    let taskOwner = 'other';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => url.includes('tenants/me/onboarding')
      ? init?.method === 'PATCH' && id !== 'admin' && !String(init.body).includes('import')
        ? new Response(null, { status: 403 })
        : Response.json({ success: true, data: { tenantId: 'workspace', initialized: true,
            completed: true, canManage: id === 'admin', steps: {}, updatedAt: new Date().toISOString() } })
      : Response.json({ data: url.includes('profile/me')
      ? { id, tenantId: 'workspace', userRoles: [{ role: { name: id === 'admin' ? 'ADMIN' : 'SALES_REP' } }] }
      : { data: [{ ownerId: taskOwner, status: 'COMPLETED' }] } })));
    const req = () => new NextRequest('https://example.test/api/onboarding', {
      headers: { authorization: 'Bearer test', 'x-tenant-id': 'workspace' }, method: 'PUT', body: JSON.stringify({ completed: true }),
    });
    expect((await PUT(req())).status).toBe(200);
    id = 'invited';
    expect((await PUT(req())).status).toBe(403);
    expect((await (await GET(req())).json()).personal.activatedAt).toBeNull();
    const imported = await PUT(new NextRequest('https://example.test/api/onboarding', {
      headers: { authorization: 'Bearer test', 'x-tenant-id': 'workspace' },
      method: 'PUT', body: JSON.stringify({ steps: { import: true } }),
    }));
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({ canManage: false, personal: { role: 'SALES_REP' } });
    taskOwner = id;
    expect((await (await GET(req())).json()).personal.activatedAt).toBeTruthy();
    id = 'admin';
    const workspace = await (await GET(req())).json();
    expect(workspace.completed).toBe(true);
    expect(workspace.cohorts[0]).toMatchObject({ role: 'SALES_REP', started: 1, activated: 1 });
  } finally {
    cwd.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
