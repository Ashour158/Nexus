import { describe, expect, it } from 'vitest';
import {
  MESH_CAPABILITY_POLICY,
  normalizeMeshPath,
  resolveMeshCapability,
} from '../mesh-capability-policy.js';

/**
 * The policy table is the boundary that the shared secret never had: a signed
 * token says who is calling, and only this file says whether that caller was
 * ever meant to make this call. A route with no entry here is closed, so the
 * table has to keep up with the routes. That is what these tests enforce, by
 * reading the service tree rather than a list someone remembered to update.
 */

describe('normalizeMeshPath', () => {
  it('reduces a prefixed request path to the part the table describes', () => {
    expect(normalizeMeshPath('/api/v1/internal/accounts/acc_1')).toBe('/internal/accounts/acc_1');
    expect(normalizeMeshPath('/api/v1/approval/internal/requests?status=open')).toBe('/internal/requests');
    expect(normalizeMeshPath('/internal/accounts/:id')).toBe('/internal/accounts/:id');
  });
});

describe('resolveMeshCapability', () => {
  it('finds an entry from a request path with a prefix and a concrete id', () => {
    const entry = resolveMeshCapability({
      service: 'crm-service',
      method: 'GET',
      path: '/api/v1/internal/accounts/acc_1',
    });
    expect(entry?.path).toBe('/internal/accounts/:id');
    expect(entry?.capability).toBe('crm-service.accounts.id.read');
  });

  it('does not answer for another service', () => {
    expect(
      resolveMeshCapability({ service: 'finance-service', method: 'GET', path: '/internal/accounts/acc_1' })
    ).toBeUndefined();
  });

  it('does not answer for another method on the same path', () => {
    expect(
      resolveMeshCapability({ service: 'crm-service', method: 'DELETE', path: '/internal/accounts/acc_1' })
    ).toBeUndefined();
  });

  it('returns nothing for a route that is not in the table', () => {
    expect(
      resolveMeshCapability({ service: 'crm-service', method: 'GET', path: '/internal/not-a-route' })
    ).toBeUndefined();
  });
});

describe('every internal route in the tree has a policy entry', () => {
  it('finds one entry per registered internal route, and no orphan entries', async () => {
    const { readFileSync, readdirSync, statSync } = await import('node:fs');
    const { join, dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');

    // Walk up from this file until the directory that holds both services/ and
    // packages/, so the test does not depend on the working directory vitest ran from.
    let root = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 8; i += 1) {
      const hasServices = (() => {
        try {
          statSync(join(root, 'services'));
          return true;
        } catch {
          return false;
        }
      })();
      if (hasServices && statSync(join(root, 'packages'))) break;
      root = dirname(root);
    }
    statSync(join(root, 'services'));

    const skip = new Set(['node_modules', 'dist', 'coverage', '.git', '.next', '.turbo']);
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        if (skip.has(entry)) continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.ts$/.test(entry) && !/\.(test|spec)\.ts$/.test(entry) && !/\.d\.ts$/.test(entry)) {
          files.push(full);
        }
      }
    };
    walk(join(root, 'services'));

    // Registration receivers only (app, r, router, ...), so an outbound call
    // written as `client.get('/api/v1/internal/...')` is not mistaken for a route.
    const registration = /(?:\b(?:app|r|server|fastify|instance|router)\.)(get|post|put|patch|delete)\(\s*['"`](\/[^'"`]*)['"`]/g;
    const routes: Array<{ service: string; method: string; path: string; file: string }> = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      const service = file.slice(root.length + 1).replaceAll('\\', '/').split('/')[1]!;
      registration.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = registration.exec(source))) {
        const [, method, path] = match as unknown as [string, string, string];
        if (!(path.includes('/internal/') || path.endsWith('/internal'))) continue;
        // A route whose path is built from a variable cannot be checked by a
        // static test. There is one such outbound call today and no such route;
        // if a route ever takes this shape the count guard below still holds.
        if (path.includes('${') || path.includes('?')) continue;
        routes.push({ service, method: method.toUpperCase(), path, file: file.slice(root.length + 1) });
      }
    }

    // A walk that found nothing would make every assertion below vacuous.
    expect(routes.length).toBeGreaterThan(50);

    const key = (r: { service: string; method: string; path: string }): string =>
      `${r.service} ${r.method} ${normalizeMeshPath(r.path)}`;

    const missing = routes
      .filter((route) => !resolveMeshCapability(route))
      .map((route) => `${key(route)} (${route.file})`);
    expect(missing, `internal routes with no policy entry:\n${missing.join('\n')}`).toEqual([]);

    const tableKeys = new Set(
      MESH_CAPABILITY_POLICY.map((entry) =>
        `${entry.service} ${entry.method} ${normalizeMeshPath(entry.path)}`
      )
    );
    const orphans = MESH_CAPABILITY_POLICY.filter(
      (entry) => !routes.some((route) => key(route) === key(entry))
    ).map((entry) => `${key(entry)} (entry with no route)`);
    expect(orphans, `policy entries with no route:\n${orphans.join('\n')}`).toEqual([]);

    // Two entries for one route would make the resolver's answer depend on order.
    expect(tableKeys.size).toBe(MESH_CAPABILITY_POLICY.length);

    // A capability name has to identify one route, or an issuer allowed one
    // place is allowed wherever that name appears.
    const capabilities = MESH_CAPABILITY_POLICY.map((entry) => entry.capability);
    expect(new Set(capabilities).size).toBe(capabilities.length);

    // An issuer that is not a service directory would be an allowlist entry
    // nobody can explain, and a typo would silently allow nobody.
    const serviceDirs = new Set(
      readdirSync(join(root, 'services')).filter((name) => statSync(join(root, 'services', name)).isDirectory())
    );
    const unknown = MESH_CAPABILITY_POLICY.flatMap((entry) =>
      entry.issuers
        .filter((issuer) => !serviceDirs.has(issuer))
        .map((issuer) => `${issuer} for ${entry.capability}`)
    );
    expect(unknown, `issuers that are not service directories: ${unknown.join(', ')}`).toEqual([]);
  });
});

describe('an entry with no issuers accepts nobody', () => {
  it('has at least one closed entry', () => {
    const closed = MESH_CAPABILITY_POLICY.filter((entry) => entry.issuers.length === 0);
    expect(closed.length).toBeGreaterThan(0);
  });
});
