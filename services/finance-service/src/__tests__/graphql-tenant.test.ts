/**
 * finance-service: a token for tenant B must not reach tenant A's rows.
 *
 * The hole this closes: the GraphQL context took the tenant from the caller's own `x-tenant-id`
 * header, so any authenticated caller could name another tenant. The context now reads
 * `x-nexus-verified-tenant`, which the route handler sets from the request context the auth hook
 * filled after verifying the JWT, and refuses when it is absent.
 *
 * These are the direct assertions, not a regression guard. On the old code both fail: the first
 * because the caller's header is obeyed, the second because a context told tenant B comes back
 * holding tenant A.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { buildContext } from '../graphql/context.js';
import { resolvers } from '../graphql/resolvers.js';
import { PERMISSIONS, VERIFIED_TENANT_HEADER } from '@nexus/service-utils';

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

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

afterEach(() => vi.unstubAllEnvs());

function reader(tenantId: string, permissions: string[] = [PERMISSIONS.PRODUCTS.READ]) {
  const secret = randomUUID();
  vi.stubEnv('JWT_SECRET',secret);
  vi.stubEnv('AUTH_JWKS_URL','');
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = encode({alg:'HS256',typ:'JWT'}) + '.' + encode({
    sub:'catalog-reader', tenantId, permissions, roles:[], exp:Math.floor(Date.now()/1000)+300,
  });
  return 'Bearer ' + input + '.' + createHmac('sha256',secret).update(input).digest('base64url');
}

function requestWith(headers: Record<string, string>) {
  return { request: new Request('http://finance-service/graphql', { headers }) };
}

describe('finance-service: the GraphQL tenant cannot be chosen by the caller', () => {
  it('refuses a request whose only tenant is the caller-supplied x-tenant-id header', async () => {
    const createContext = buildContext(fakePrisma());
    await expect(createContext(requestWith({ 'x-tenant-id': TENANT_B }) as any)).rejects.toThrow(
      /no verified tenant/i,
    );
  });

  it.each(['missing','different tenant','no permission'])('denies a reader with %s credentials', async reason => {
    const authorization = reason === 'missing' ? '' : reason === 'different tenant' ? reader(TENANT_A) : reader(TENANT_B, []);
    const ctx = await buildContext(fakePrisma())(requestWith({ [VERIFIED_TENANT_HEADER]: TENANT_B, authorization }));
    await expect(resolvers.Query.products(null, {}, ctx)).rejects.toThrow(reason === 'no permission' ? /missing permission: products:read/i : /forbidden/i);
  });

  it('reads tenant B from the verified header and does not return tenant A rows', async () => {
    const createContext = buildContext(fakePrisma());
    // What the route handler leaves behind after the auth hook verified a token for tenant B.
    const ctx: any = await createContext(
      requestWith({ [VERIFIED_TENANT_HEADER]: TENANT_B, 'x-tenant-id': TENANT_A, authorization:reader(TENANT_B) }) as any,
    );
    expect(ctx.tenantId).toBe(TENANT_B);

    const root = { ...(resolvers as any).Query, ...(resolvers as any).Mutation };
    const field = root['products'];
    expect(typeof field).toBe('function');
    const rows = await field(null, {}, ctx);
    expect(rows).toEqual([expect.objectContaining({id:'row-b'})]);
    expect(rows.some((r: any) => r.tenantId === TENANT_A)).toBe(false);
  });
});
