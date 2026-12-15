/**
 * approval-service: a token for tenant B must not reach tenant A's rows.
 *
 * The hole this closes: the GraphQL context took the tenant from the caller's own `x-tenant-id`
<<<<<<< HEAD
 * header, so any authenticated caller could name another tenant.
 *
 * This service already carried the stronger version of that fix when this branch was written: its
 * context verifies the bearer token itself (signature, exp, nbf) and takes BOTH the tenant and the
 * user id from the verified payload, returning a null context when the token is absent or
 * unverifiable. The branch's header-based version was dropped here rather than merged on top, so
 * these assertions are against the verified-token context that ships.
 *
 * Two things are asserted, and the second is the one that matters: a request with no token and a
 * request with a forged one both come back with no tenant, and a caller-supplied `x-tenant-id` is
 * ignored when the token says otherwise.
 */
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildContext } from '../graphql/context.js';
import { resolvers } from '../graphql/resolvers.js';

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const SECRET = 'graphql-tenant-test-secret';
const savedEnv = { secret: process.env.JWT_SECRET, jwks: process.env.AUTH_JWKS_URL };
=======
 * header, so any authenticated caller could name another tenant. The context now reads
 * `x-nexus-verified-tenant`, which the route handler sets from the request context the auth hook
 * filled after verifying the JWT, and refuses when it is absent.
 *
 * These are the direct assertions, not a regression guard. On the old code both fail: the first
 * because the caller's header is obeyed, the second because a context told tenant B comes back
 * holding tenant A.
 */
import { describe, expect, it } from 'vitest';
import { buildContext } from '../graphql/context.js';
import { resolvers } from '../graphql/resolvers.js';
import { VERIFIED_TENANT_HEADER } from '@nexus/service-utils';

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
>>>>>>> c960b12 (fix(graphql): the tenant cannot be chosen by the caller in twelve services)

/**
 * A stand-in for Prisma that answers from two tenants' rows. A query carrying a tenant predicate
 * gets that tenant's rows; a query carrying none gets BOTH, so a resolver that forgets to scope is
 * caught here rather than in production.
 */
function fakePrisma() {
  const rows = [
    { id: 'row-a', tenantId: TENANT_A, name: 'row-a' },
    { id: 'row-b', tenantId: TENANT_B, name: 'row-b' },
  ];
  const answer = (args: any) => {
    const where = args?.where ?? {};
    if (typeof where.tenantId === 'string') return rows.filter((r) => r.tenantId === where.tenantId);
    if (where.tenantId && typeof where.tenantId === 'object' && 'in' in where.tenantId) {
      return rows.filter((r) => (where.tenantId.in as string[]).includes(r.tenantId));
    }
    return rows;
  };
  const model = {
    findMany: async (args: any) => answer(args),
    findFirst: async (args: any) => answer(args)[0] ?? null,
    findUnique: async (args: any) => answer(args)[0] ?? null,
    count: async (args: any) => answer(args).length,
    aggregate: async (args: any) => ({ _count: answer(args).length }),
    groupBy: async (args: any) => answer(args),
  };
  return new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then') return undefined;
      if (typeof prop === 'string' && prop.startsWith('$')) return async () => [];
      return model;
    },
  }) as any;
}

function requestWith(headers: Record<string, string>) {
  return { request: new Request('http://approval-service/graphql', { headers }) };
}

<<<<<<< HEAD
/**
 * HS256 by hand, with node:crypto, because this service does not depend on jose
 * and a test should not add a dependency the code under test does not have.
 */
function tokenFor(tenantId: string, sub = 'user-b', secret = SECRET) {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ tenantId, sub, iat: now, exp: now + 300 });
  const signature = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

describe('approval-service: the GraphQL tenant cannot be chosen by the caller', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = SECRET;
    delete process.env.AUTH_JWKS_URL;
  });

  afterAll(() => {
    if (savedEnv.secret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = savedEnv.secret;
    if (savedEnv.jwks !== undefined) process.env.AUTH_JWKS_URL = savedEnv.jwks;
  });

  it('gives no tenant to a request with no token, even when it names one in x-tenant-id', async () => {
    const createContext = buildContext(fakePrisma());
    const ctx: any = await createContext(requestWith({ 'x-tenant-id': TENANT_A }) as any);
    expect(ctx.tenantId).toBeNull();
    expect(ctx.userId).toBeNull();
  });

  it('gives no tenant to a forged token', async () => {
    const forged = tokenFor(TENANT_A, 'user-a', 'not-the-secret');
    const createContext = buildContext(fakePrisma());
    const ctx: any = await createContext(
      requestWith({ authorization: `Bearer ${forged}`, 'x-tenant-id': TENANT_A }) as any,
    );
    expect(ctx.tenantId).toBeNull();
  });

  it('reads tenant B from the verified token and ignores x-tenant-id naming tenant A', async () => {
    const token = tokenFor(TENANT_B);
    const createContext = buildContext(fakePrisma());
    const ctx: any = await createContext(
      requestWith({ authorization: `Bearer ${token}`, 'x-tenant-id': TENANT_A }) as any,
    );
    expect(ctx.tenantId).toBe(TENANT_B);
    expect(ctx.userId).toBe('user-b');
=======
describe('approval-service: the GraphQL tenant cannot be chosen by the caller', () => {
  it('refuses a request whose only tenant is the caller-supplied x-tenant-id header', async () => {
    const createContext = buildContext(fakePrisma());
    await expect(createContext(requestWith({ 'x-tenant-id': TENANT_B }) as any)).rejects.toThrow(
      /no verified tenant/i,
    );
  });

  it('reads tenant B from the verified header and does not return tenant A rows', async () => {
    const createContext = buildContext(fakePrisma());
    // What the route handler leaves behind after the auth hook verified a token for tenant B.
    const ctx: any = await createContext(
      requestWith({ [VERIFIED_TENANT_HEADER]: TENANT_B, 'x-tenant-id': TENANT_A }) as any,
    );
    expect(ctx.tenantId).toBe(TENANT_B);
>>>>>>> c960b12 (fix(graphql): the tenant cannot be chosen by the caller in twelve services)

    const root = { ...(resolvers as any).Query, ...(resolvers as any).Mutation };
    const field = root['approvalPolicies'];
    expect(typeof field).toBe('function');
    const rows = await field(null, {}, ctx);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.some((r: any) => r.tenantId === TENANT_A)).toBe(false);
  });
});
