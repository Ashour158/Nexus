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
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json({ data: url.includes('profile/me')
      ? { id, tenantId: 'workspace', userRoles: [{ role: { name: id === 'admin' ? 'ADMIN' : 'SALES_REP' } }] }
      : { data: [{ ownerId: taskOwner, status: 'COMPLETED' }] } })));
    const req = () => new NextRequest('https://example.test/api/onboarding', {
      headers: { authorization: 'Bearer test', 'x-tenant-id': 'wrong' }, method: 'PUT', body: JSON.stringify({ completed: true }),
    });
    expect((await PUT(req())).status).toBe(200);
    id = 'invited';
    expect((await PUT(req())).status).toBe(403);
    expect((await (await GET(req())).json()).personal.activatedAt).toBeNull();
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
