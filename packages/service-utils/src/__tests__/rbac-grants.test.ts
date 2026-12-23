/**
 * Role-grant audit for the knowledge namespace.
 *
 * Adding a permission string to the catalogue is not a local change: central
 * route authorization derives a resource requirement from the URL, so the
 * moment `knowledge:read` exists every `/api/v1/knowledge/*` route is gated on
 * it. That cuts both ways, and both failures are silent:
 *
 *   - a namespace with no role grant locks a screen for everyone but admins
 *   - a role granted more than it needs is an over-grant nobody notices
 *
 * These assertions pin the grants so the next change to the catalogue has to
 * face them.
 */

import { describe, expect, it } from 'vitest';
import { PERMISSIONS, ROLE_PERMISSIONS, resolveRecordScope } from '../rbac.js';
import { evaluateRouteAccess } from '../route-authorization.js';

const ROLES = Object.keys(ROLE_PERMISSIONS);
const READ_ACTIONS = new Set(['read', 'export', 'view', 'list']);

/**
 * Write actions a READ_ONLY seat may hold because they can only reach the
 * caller's own rows, never tenant data. The allowlist is enumerated on purpose:
 * a new entry is a decision somebody has to write down and defend, and every
 * permission NOT listed here must still be a read action.
 *
 * `notifications:update` is the only entry today, and it is self-scoped by the
 * three places that use it in services/notification-service:
 *   - markAsRead      where: { id, tenantId, userId: jwt.sub }
 *   - markAllRead     where: { tenantId, userId: jwt.sub }
 *   - deleteNotification where: { id, tenantId, userId: jwt.sub }
 * Clearing your own notification bell is not a write to customer data, and
 * denying it left a read-only seat unable to dismiss its own notifications.
 */
const SELF_SCOPED_WRITE_ACTIONS = new Set(['notifications:update']);

describe('knowledge namespace grants', () => {
  it('gives the write grant to ADMIN only', () => {
    const writers = ROLES.filter((role) =>
      (ROLE_PERMISSIONS[role] ?? []).some(
        (permission) => permission === PERMISSIONS.KNOWLEDGE.MANAGE || permission === 'knowledge:*'
      )
    );
    expect(writers).toEqual(['ADMIN']);
  });

  it('gives the read grant to every role that answers tickets', () => {
    // An agent who can read a ticket must be able to open the article linked to
    // it, or the KB is decorative.
    const ticketRoles = ROLES.filter((role) =>
      (ROLE_PERMISSIONS[role] ?? []).includes(PERMISSIONS.TICKETS.READ)
    );
    expect(ticketRoles.length).toBeGreaterThan(0);
    for (const role of ticketRoles) {
      expect(ROLE_PERMISSIONS[role], role).toContain(PERMISSIONS.KNOWLEDGE.READ);
    }
  });

  it('keeps READ_ONLY read-only across every resource, knowledge included', () => {
    const permissions = ROLE_PERMISSIONS.READ_ONLY ?? [];
    expect(permissions.length).toBeGreaterThan(0);
    for (const permission of permissions) {
      expect(permission, 'READ_ONLY must not hold a wildcard').not.toContain('*');
      if (SELF_SCOPED_WRITE_ACTIONS.has(permission)) continue;
      const action = permission.split(':')[1] ?? '';
      expect(READ_ACTIONS.has(action), `READ_ONLY holds ${permission}`).toBe(true);
    }
  });

  it('keeps the self-scoped write allowlist free of wildcards and tenant data', () => {
    // The allowlist is the one hole in the invariant above, so it is asserted
    // too: every entry must be a namespaced permission, never a wildcard, and
    // never a bare resource write.
    for (const permission of SELF_SCOPED_WRITE_ACTIONS) {
      expect(permission).not.toContain('*');
      expect(permission.split(':').length).toBe(2);
    }
  });

  it('denies a READ_ONLY seat the knowledge write at the central layer', () => {
    const permissions = ROLE_PERMISSIONS.READ_ONLY ?? [];
    expect(evaluateRouteAccess(permissions, 'GET', '/api/v1/knowledge/search').allowed).toBe(true);
    expect(evaluateRouteAccess(permissions, 'POST', '/api/v1/knowledge/articles').allowed).toBe(false);
  });
});

it.each(ROLES)('%s can access its own notification inbox', (role) => {
  const grants = ROLE_PERMISSIONS[role] ?? [];
  for (const action of ['read', 'update']) {
    expect(grants.some(p => ['*', 'notifications:*', 'notifications:' + action].includes(p))).toBe(true);
  }
});

it('scopes read-only users to their own commercial records', () => {
  expect(resolveRecordScope(ROLE_PERMISSIONS.READ_ONLY ?? [], PERMISSIONS.QUOTES.READ)).toBe('own');
});
