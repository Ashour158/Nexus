import { ForbiddenError, PERMISSIONS, ROLE_PERMISSIONS, ValidationError, checkPermission, publishAccessState } from '@nexus/service-utils';
import { resolveUserPermissions } from './permissions.js';

export const knownPermissions = new Set<string>([
  ...Object.values(PERMISSIONS).flatMap(resource => Object.values(resource)),
  ...Object.values(ROLE_PERMISSIONS).flat(),
  'roles:read', 'roles:create', 'roles:update', 'roles:delete',
]);

// Permission gates treat :own as enough for a plain read. Delegation must not:
// a plain read is an all-record grant when the recipient lists records.
export function requireGrantCeiling(held: string[], grants: string[]) {
  for (const grant of grants) {
    // The mail routes explicitly allow settings:* for every template read
    // and own-mailbox operation. This preserves admin invitation of standard reps.
    if (held.includes('settings:*') && ['templates:read', 'mailboxes:manage'].includes(grant)) continue;
    const scoped = /:(own|team|all)$/.test(grant) || grant.endsWith(':*') || grant === '*';
    if (!checkPermission(held, scoped ? grant : grant + ':all')) {
      throw new ForbiddenError('an equal or broader grant for each assigned permission');
    }
  }
}

export function requireRoleCeiling(held: string[], roles: {name: string; permissions: unknown}[]) {
  requireGrantCeiling(held, resolveUserPermissions(roles).permissions);
}

export function validateCustomRole(held: string[], input: {name?: string; permissions?: string[]}) {
  if (input.name !== undefined) {
    input.name = input.name.trim();
    if (!input.name || input.name.toLowerCase() === 'superadmin' || Object.hasOwn(ROLE_PERMISSIONS, input.name.toUpperCase()) || input.name in Object.prototype) {
      throw new ValidationError('Choose a non-empty custom role name distinct from a built-in role.');
    }
  }
  if (!input.permissions) return;
  requireGrantCeiling(held, input.permissions);
  for (const permission of input.permissions) {
    const base = permission.replace(/:(own|team|all)$/, '');
    if (!knownPermissions.has(permission) && (!knownPermissions.has(base) || base.includes('*'))) {
      throw new ValidationError('Unknown permission. Choose a grant from the permissions list.');
    }
  }
}

export async function refreshAccess(tenantId: string, users: {id:string; accessVersion:number; isActive:boolean}[]) {
  await Promise.all(users.map(user => publishAccessState(
    {tenantId, sub:user.id, accessVersion:user.accessVersion}, user.isActive, true
  )));
}
