import { describe, expect, it } from 'vitest';
import {
  ACTION_PERMISSIONS,
  actorFromJwt,
  actorPermissions,
  assertSameTenant,
  authorizeAction,
  modulePermission,
  requiredPermissionFor,
} from '../authorization.js';

describe('requiredPermissionFor', () => {
  it('maps side-effect actions to the permission their API needs', () => {
    expect(requiredPermissionFor('SEND_NOTIFICATION')).toBe('notifications:update');
    expect(requiredPermissionFor('CREATE_TASK')).toBe('activities:create');
    expect(requiredPermissionFor('WEBHOOK')).toBe('integrations:manage');
    expect(requiredPermissionFor('APPROVAL_REQUEST')).toBe('settings:update');
  });

  it('resolves record writes per module', () => {
    expect(requiredPermissionFor('SET_FIELD', 'deal')).toBe('deals:update');
    expect(requiredPermissionFor('UPDATE_FIELD', 'contact')).toBe('contacts:update');
    expect(requiredPermissionFor('ASSIGN', 'deal')).toBe('deals:assign');
    expect(requiredPermissionFor('ASSIGN', 'account')).toBe('accounts:update');
  });

  it('returns null for an unknown action and for an unmapped module', () => {
    expect(requiredPermissionFor('DROP_DATABASE')).toBeNull();
    expect(requiredPermissionFor('SET_FIELD', 'unobtainium')).toBeNull();
    expect(modulePermission('SET_FIELD', undefined)).toBeNull();
  });

  it('has a mapping for every action the engine advertises', () => {
    for (const type of ['SEND_NOTIFICATION', 'NOTIFY', 'CREATE_TASK', 'CREATE_ACTIVITY', 'EMAIL', 'SEND_EMAIL', 'WEBHOOK', 'UPDATE_FIELD', 'SET_FIELD', 'ASSIGN', 'APPROVAL_REQUEST']) {
      expect(ACTION_PERMISSIONS[type]).toBeDefined();
    }
  });
});

describe('authorizeAction', () => {
  it('allows the platform principal (event and schedule triggers)', () => {
    const decision = authorizeAction({ actionType: 'SEND_NOTIFICATION' });
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toMatch(/platform principal/);
  });

  it('allows a user who holds the permission', () => {
    const decision = authorizeAction({
      actionType: 'SET_FIELD',
      module: 'deal',
      actor: { kind: 'user', userId: 'u1', permissions: ['deals:update'] },
    });
    expect(decision.allowed).toBe(true);
  });

  it('refuses a user who does not hold the permission', () => {
    const decision = authorizeAction({
      actionType: 'WEBHOOK',
      module: 'deal',
      actor: { kind: 'user', userId: 'u2', permissions: ['deals:read'] },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/does not hold integrations:manage/);
  });

  it('refuses an own-scoped grant for a rule that is not record-scoped', () => {
    const decision = authorizeAction({
      actionType: 'SET_FIELD',
      module: 'deal',
      actor: { kind: 'user', userId: 'rep', permissions: ['deals:update:own'] },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/only holds deals:update:own/);
  });

  it('allows a team-scoped grant, which is broader than one record', () => {
    const decision = authorizeAction({
      actionType: 'SET_FIELD',
      module: 'deal',
      actor: { kind: 'user', userId: 'mgr', permissions: ['deals:update:team'] },
    });
    expect(decision.allowed).toBe(true);
  });

  it('refuses a user with no recorded permissions', () => {
    const decision = authorizeAction({
      actionType: 'CREATE_TASK',
      actor: { kind: 'user', userId: 'ghost', permissions: [] },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/no recorded permissions/);
  });

  it('denies by default for an unmapped action type', () => {
    const decision = authorizeAction({ actionType: 'RUN_SHELL' });
    expect(decision.allowed).toBe(false);
    expect(decision.permission).toBe('unknown');
    expect(decision.reason).toMatch(/deny by default/);
  });

  it('derives permissions from roles when no explicit list is given', () => {
    expect(actorPermissions({ kind: 'user', roles: ['ADMIN'] })).toContain('workflows:*');
    const admin = authorizeAction({
      actionType: 'WEBHOOK',
      actor: { kind: 'user', userId: 'a', roles: ['ADMIN'] },
    });
    expect(admin.allowed).toBe(true);

    const readOnly = authorizeAction({
      actionType: 'WEBHOOK',
      actor: { kind: 'user', userId: 'r', roles: ['READ_ONLY'] },
    });
    expect(readOnly.allowed).toBe(false);
  });

  it('builds a user actor from a JWT payload', () => {
    const actor = actorFromJwt({ sub: 'u9', roles: ['SALES_MANAGER'], permissions: ['deals:update'] });
    expect(actor).toEqual({ kind: 'user', userId: 'u9', roles: ['SALES_MANAGER'], permissions: ['deals:update'] });
  });
});

describe('assertSameTenant', () => {
  it('passes when the tenants agree', () => {
    expect(() => assertSameTenant('t1', 't1')).not.toThrow();
  });

  it('throws on a mismatch, naming both tenants', () => {
    expect(() => assertSameTenant('t1', 't2')).toThrow(/Tenant boundary violation.*"t1".*"t2"/);
  });

  it('throws when the payload carries no tenant at all', () => {
    expect(() => assertSameTenant('t1', undefined)).toThrow(/\(none\)/);
  });
});
