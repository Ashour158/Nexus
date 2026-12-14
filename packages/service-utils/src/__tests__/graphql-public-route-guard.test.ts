import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * The one-line change that would open auth-service's GraphQL surface to the internet.
 *
 * `/graphql` on auth-service requires a principal today, and it gets that from a single place:
 * `isPublicRoute` in packages/service-utils/src/server.ts does not list it, so the preHandler at
 * server.ts:422-452 calls `request.jwtVerify()` on every request. Every one of the thirteen
 * operations on that subgraph inherits that one control.
 *
 * That control is also the reason GraphQL `login` is dead: it cannot run without a token, which is
 * the opposite of what a login is for. Someone will notice, and the shortest fix in front of them
 * is to add `/graphql` to `isPublicRoute`. That one line would expose, with no principal and no
 * permission check:
 *
 *   users(limit, offset)     every user in every tenant: email, name, role, isActive, lastLogin
 *   user(id)                 any user by id, across tenants
 *   tenant(id)               any tenant by id: name, domain, settings, isActive
 *   createUser(input)        creates a user in any tenant, with any roleId
 *   createTenant(input)      creates a tenant
 *   updateTenant(id, input)  renames, disables or rewrites the settings of any tenant
 *
 * The fix for the dead login is a public allowlist of login-shaped operations with a principal
 * check on the rest, not a public route. Until that exists, this test holds the line: if `/graphql`
 * ever becomes a public route, it fails and says why.
 *
 * What this proves: the source of `isPublicRoute` contains no reference to graphql, and no service
 * declares a graphql public prefix. What it does not prove: that a path built by concatenation
 * elsewhere, or a new public-route mechanism added later, is caught. The controls below fail the
 * test if the function body cannot be found, so a rename cannot turn this into a silent pass.
 */

const REPO_ROOT = resolve(__dirname, '../../../..');
const SERVER_TS = resolve(REPO_ROOT, 'packages/service-utils/src/server.ts');

/** The body of `function isPublicRoute`, brace-matched, so a rename or a move fails loudly. */
function isPublicRouteBody(): string {
  const src = readFileSync(SERVER_TS, 'utf-8');
  const start = src.indexOf('function isPublicRoute(');
  expect(start, 'isPublicRoute not found in server.ts: if it moved, move this test with it').toBeGreaterThan(-1);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error('isPublicRoute body is not brace-balanced');
}

describe('isPublicRoute never admits a graphql path', () => {
  const body = isPublicRouteBody();

  it('extracts the real function body (controls, so an empty slice cannot pass)', () => {
    expect(body.length).toBeGreaterThan(500);
    expect(body).toContain('/health');
    expect(body).toContain('/api/v1/auth/login');
  });

  it('contains no reference to graphql at all, in any spelling', () => {
    // Any occurrence, not just the literal path: '/' + 'graphql', a template string, or a regex
    // fragment would all open the same surface.
    expect(
      body.toLowerCase().includes('graphql'),
      'isPublicRoute now mentions graphql. Adding /graphql there makes the auth-service subgraph ' +
        'anonymous and exposes users, user(id), tenant(id), createUser, createTenant and ' +
        'updateTenant with no principal and no permission check. If GraphQL login must work, ' +
        'allowlist login-shaped operations inside the resolver and keep the route authenticated.',
    ).toBe(false);
  });

  it('no service declares a graphql public prefix as a way around it', () => {
    const services = resolve(REPO_ROOT, 'services');
    const offenders: string[] = [];
    for (const name of readdirSync(services)) {
      const dir = join(services, name);
      if (!statSync(dir).isDirectory()) continue;
      const index = join(dir, 'src/index.ts');
      let src: string;
      try {
        src = readFileSync(index, 'utf-8');
      } catch {
        continue;
      }
      for (const match of src.matchAll(/publicPrefixes:\s*\[([^\]]*)\]/g)) {
        if (match[1]!.toLowerCase().includes('graphql')) offenders.push(`${name}: publicPrefixes ${match[1]}`);
      }
    }
    expect(offenders, `a service made a graphql prefix public:\n${offenders.join('\n')}`).toEqual([]);
  });
});
