import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * What the surfaces in this slice need, and who must have it.
 *
 * The failure this guards against is subtle and was real elsewhere tonight: a
 * permission exists in the catalogue, so central authorization enforces it, but
 * no role was granted it. Every route then 403s for non-admins, and a panel that
 * renders an empty state on failure makes that look like "no data" instead of
 * "not allowed" — the failure mode this slice already fixed once.
 *
 * The grants are read from packages/service-utils/src/rbac.ts as source text
 * rather than imported: that module is Fastify-typed and pulls server types into
 * the web typecheck. If its shape changes, the parse below throws with a clear
 * message instead of silently passing.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const RBAC_PATH = path.resolve(HERE, '../../../../../packages/service-utils/src/rbac.ts');

function parseRolePermissions(): Record<string, string[]> {
  const source = readFileSync(RBAC_PATH, 'utf8');
  const start = source.indexOf('export const ROLE_PERMISSIONS');
  if (start === -1) throw new Error('ROLE_PERMISSIONS not found in rbac.ts');
  const block = source.slice(start, source.indexOf('\n};', start));
  // Strip line comments so `// ...` prose is not parsed as grants.
  const stripped = block
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');

  const roles: Record<string, string[]> = {};
  const entry = /([A-Z][A-Z0-9_]*):\s*\[([^\]]*)\]/g;
  let match: RegExpExecArray | null;
  while ((match = entry.exec(stripped)) !== null) {
    roles[match[1]] = match[2]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  }
  if (Object.keys(roles).length < 5) {
    throw new Error(`Parsed only ${Object.keys(roles).length} roles — rbac.ts changed shape`);
  }
  return roles;
}

const ROLE_PERMISSIONS = parseRolePermissions();
const permsOf = (role: string) => ROLE_PERMISSIONS[role] ?? [];

/**
 * True when a grant list covers `resource:action`.
 * Accepts `resource:*`, `*`, and the scoped forms `resource:action:own|team`.
 */
function grants(perms: string[], resource: string, action: string): boolean {
  return perms.some((grant) => {
    if (grant === '*') return true;
    const [gResource, gAction] = grant.split(':');
    if (gResource !== resource) return false;
    return gAction === '*' || gAction === action;
  });
}

describe('deal room and stakeholder map permissions', () => {
  it('grants deals:read to the roles that are meant to see deals at all', () => {
    for (const role of ['SALES_REP', 'SALES_MANAGER', 'FINANCE', 'CUSTOMER_SUCCESS', 'READ_ONLY']) {
      expect(grants(permsOf(role), 'deals', 'read'), `${role} cannot read deals`).toBe(true);
    }
  });

  it('lets a rep and a manager add a stakeholder, not only read one', () => {
    for (const role of ['SALES_REP', 'SALES_MANAGER', 'ADMIN', 'SUPER_ADMIN']) {
      expect(grants(permsOf(role), 'deals', 'update'), `${role} cannot update deals`).toBe(true);
    }
  });

  it('does not hand stakeholder writes to read-only roles', () => {
    for (const role of ['READ_ONLY', 'MARKETING']) {
      expect(grants(permsOf(role), 'deals', 'update'), `${role} should not write deals`).toBe(false);
    }
  });
});

describe('guided setup permissions', () => {
  // The setup screen and the template seeder write configuration: pipeline,
  // custom modules and saved reports. Every service behind them requires
  // settings:update, so the screen shows PermissionDenied without it.
  it('grants settings:update to administrators', () => {
    for (const role of ['ADMIN', 'SUPER_ADMIN']) {
      expect(grants(permsOf(role), 'settings', 'update'), `${role} cannot configure`).toBe(true);
    }
  });

  it('keeps settings:update away from sales roles, which is why the screen gates', () => {
    for (const role of ['SALES_REP', 'SALES_MANAGER', 'FINANCE', 'CUSTOMER_SUCCESS', 'READ_ONLY']) {
      expect(grants(permsOf(role), 'settings', 'update'), `${role} unexpectedly configures`).toBe(false);
    }
  });
});
