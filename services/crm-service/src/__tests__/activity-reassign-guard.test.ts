/**
 * Who may move a task to another owner. The PATCH /activities/:id route refuses
 * with REASSIGN_FORBIDDEN whenever this answers false and the owner changes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mayReassignActivity } from '../routes/activities.routes.js';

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
    const patch = src.slice(src.indexOf("r.patch(\n        '/activities/:id'"));
    expect(patch.indexOf('mayReassign(')).toBeGreaterThan(-1);
    expect(patch.indexOf('mayReassign(')).toBeLessThan(patch.indexOf('activities.updateActivity('));
    expect(patch).toContain('REASSIGN_FORBIDDEN');
  });
});
