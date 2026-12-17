import { describe, expect, it, vi } from 'vitest';
import { useAuthStore } from './auth.store';

vi.unmock('@/stores/auth.store');

function asUser(permissions: string[], roles: string[] = []) {
  useAuthStore.setState({ permissions, roles });
  return useAuthStore.getState().hasPermission;
}

describe('scoped sales permissions', () => {
  it.each(['deals', 'leads', 'accounts', 'contacts'])('opens %s for own/team readers without granting writes', (resource) => {
    const read = resource + ':read';
    for (const scope of ['own', 'team']) {
      const can = asUser([read + ':' + scope]);
      expect(can(read)).toBe(true);
      expect(can(read + ':own')).toBe(true);
      expect(can(read + ':team')).toBe(scope === 'team');
      expect(can(read + ':all')).toBe(false);
      expect(can(resource + ':update')).toBe(false);
      expect(can(resource + ':*')).toBe(false);
      expect(can('tickets:read')).toBe(false);
    }
  });

  it('matches the broadest grant and handles wildcards and custom actions', () => {
    expect(asUser(['deals:read:own', 'deals:read:team'])('deals:read:team')).toBe(true);
    expect(asUser(['deals:read:all'])('deals:read:team')).toBe(true);
    expect(asUser(['deals:read'])('deals:read:all')).toBe(true);
    expect(asUser(['deals:*'])('deals:update:team')).toBe(true);
    expect(asUser(['*'])('deals:update')).toBe(true);
    expect(asUser(['deals:read:other'])('deals:read')).toBe(false);
    expect(asUser(['deals:read:own'])('deals:read:other')).toBe(false);
    expect(asUser([])('deals:read')).toBe(false);
  });
});
