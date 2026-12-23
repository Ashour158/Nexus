/**
 * Who may move a task to another owner. The PATCH /activities/:id route refuses
 * with REASSIGN_FORBIDDEN whenever this answers false and the owner changes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerActivitiesRoutes, mayReassignActivity } from '../routes/activities.routes.js';

const team = (...ids: string[]) => vi.fn(async () => new Set(ids));

describe('mayReassignActivity', () => {
  it('lets tenant-wide update scope assign anyone without loading a team', async () => {
    const loadTeam = team();
    expect(await mayReassignActivity({ sub: 'm1', permissions: ['activities:update'] }, 'x', 'y', loadTeam)).toBe(true);
    expect(loadTeam).not.toHaveBeenCalled();
  });

  it('lets team scope move work only inside the caller subtree', async () => {
    const jwt = { sub: 'm1', permissions: ['activities:update:team'] };
    expect(await mayReassignActivity(jwt, 'r1', 'r2', team('r1', 'r2'))).toBe(true);
    expect(await mayReassignActivity(jwt, 'm1', 'r1', team('r1'))).toBe(true);
    expect(await mayReassignActivity(jwt, 'r1', 'outsider', team('r1'))).toBe(false);
    expect(await mayReassignActivity(jwt, 'outsider', 'r1', team('r1'))).toBe(false);
  });

  it('refuses own scope and no update permission at all', async () => {
    expect(await mayReassignActivity({ sub: 'r1', permissions: ['activities:update:own'] }, 'r1', 'r2', team('r2'))).toBe(false);
    expect(await mayReassignActivity({ sub: 'r1', permissions: [] }, 'r1', 'r2', team('r2'))).toBe(false);
  });

  it('is wired into the PATCH route before the update is written', () => {
    const src = readFileSync(join(__dirname, '../routes/activities.routes.ts'), 'utf8');
    const patch = src.match(/r\.patch\(\s*'\/activities\/:id'[\s\S]*?(?=r\.delete\()/)?.[0] ?? '';
    expect(patch.indexOf('mayReassign(')).toBeGreaterThan(-1);
    expect(patch.indexOf('mayReassign(')).toBeLessThan(patch.indexOf('activities.updateActivity('));
    expect(patch).toContain('REASSIGN_FORBIDDEN');
  });
});

const fetchOwner = vi.hoisted(() => {
  const fn = vi.fn();
  vi.stubGlobal('fetch', fn);
  return fn;
});
vi.unstubAllGlobals();
const updateActivity = vi.hoisted(() => vi.fn());
vi.mock('../services/activities.service.js', () => ({ createActivitiesService: () => ({ updateActivity }) }));
vi.mock('../lib/record-write-guard.js', () => ({ guardRecordWrite: async () => ({ ok: true }) }));

describe('activity PATCH owner checks', () => {
  const target = 'c123456789012345678901234';
  const id = 'c123456789012345678901235';
  const version = new Date('2026-12-21T12:00:00Z');
  const active = { id: target, tenantId: 'tenant', isActive: true };
  async function patch(owner: unknown, etag?: string) {
    const app = Fastify();
    app.addHook('preHandler', async req => {
      req.user = { tenantId: 'tenant', sub: 'admin', permissions: ['activities:update'] } as never;
    });
    fetchOwner.mockReset().mockImplementation(async () => new Response(JSON.stringify({ success: true, data: {data: owner ? [owner] : []} }), {
      headers: { 'content-type': 'application/json' },
    }));

    updateActivity.mockClear();
    try {
      await registerActivitiesRoutes(app, {
        activity: { findFirst: async () => ({ ownerId: 'previous', updatedAt: version }) },
      } as never, {} as never);
      const response = await app.inject({
        method: 'PATCH', url: '/api/v1/activities/' + id,
        headers: { authorization: 'Bearer test', ...(etag && { 'if-match': etag }) },
        payload: { ownerId: target },
      });
      return { response, fetchOwner };
    } finally {

      await app.close();
    }
  }

  it.each([null, { ...active, isActive: false }, { ...active, tenantId: 'other' }, { ...active, id: 'wrong' }])(
    'refuses an unverified owner before writing (%j)', async owner => {
      const { response } = await patch(owner);
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('REASSIGN_FORBIDDEN');
      expect(updateActivity).not.toHaveBeenCalled();
    },
  );
  it('uses the caller identity and pins the authorized snapshot through the write', async () => {
    const { response, fetchOwner } = await patch(active);
    expect(response.statusCode).toBe(200);
    expect(fetchOwner).toHaveBeenCalledWith(expect.stringContaining('/api/v1/me/directory?userId=' + target),
      expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer test' }) }));
    expect(updateActivity).toHaveBeenCalledWith('tenant', id, { ownerId: target }, '"' + version.toISOString() + '"');
  });
  it('rejects stale client versions before checking the target', async () => {
    const { response, fetchOwner } = await patch(active, '"old"');
    expect(response.statusCode).toBe(412);
    expect(fetchOwner).not.toHaveBeenCalled();
    expect(updateActivity).not.toHaveBeenCalled();
  });
});
