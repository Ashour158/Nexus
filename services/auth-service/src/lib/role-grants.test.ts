import { expect, it } from 'vitest';
import { ROLE_PERMISSIONS } from '@nexus/service-utils';
import { requireGrantCeiling, requireRoleCeiling, validateCustomRole } from './role-grants.js';
import { validTimeZone } from './time-zone.js';

it('checks delegation using the effective record scope, even for implicit built-in grants', () => {
  expect(() => requireGrantCeiling(['deals:read:own'], ['deals:read'])).toThrow();
  expect(() => requireGrantCeiling(['deals:read:own'], ['deals:read:team'])).toThrow();
  expect(() => requireGrantCeiling(['deals:read:team'], ['deals:read:own'])).not.toThrow();
  expect(() => requireGrantCeiling(['roles:create','users:manage_roles'], ['*'])).toThrow();
  expect(() => requireRoleCeiling(ROLE_PERMISSIONS.ADMIN!, [{ name:'SUPER_ADMIN', permissions:[] }])).toThrow();
  expect(() => requireRoleCeiling(ROLE_PERMISSIONS.ADMIN!, [{ name:'SALES_REP', permissions:[] }])).not.toThrow();
  expect(() => requireRoleCeiling(['*'], [{ name:'ADMIN', permissions:[] }])).not.toThrow();
});

it('rejects invalid role names, grants and time zones', () => {
  for (const name of [' ', 'Admin', 'SUPER_ADMIN', 'constructor']) {
    expect(() => validateCustomRole(['*'], {name})).toThrow();
  }
  expect(() => validateCustomRole(['*'], {permissions:['deals:raed']})).toThrow();
  expect(() => validateCustomRole(['*'], {permissions:['roles:read:team']})).toThrow();
  expect(() => validateCustomRole(['roles:update'], {permissions:['roles:read']})).toThrow();
  expect(() => validateCustomRole(['*'], {name:'Associate', permissions:['deals:read:own']})).not.toThrow();
  expect(validTimeZone('Not/AZone')).toBe(false);
  expect(validTimeZone('Africa/Cairo')).toBe(true);
});
