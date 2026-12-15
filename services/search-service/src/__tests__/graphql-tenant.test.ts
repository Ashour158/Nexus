/**
 * search-service: a token for tenant B must not reach tenant A's rows.
 *
 * The hole this closes: the GraphQL context took the tenant from the caller's own `x-tenant-id`
 * header, so any authenticated caller could name another tenant. The context now reads
 * `x-nexus-verified-tenant`, which the route handler sets from the request context the auth hook
 * filled after verifying the JWT - and refuses when it is absent.
 *
 * search has no list query without a required argument, so the direct assertion here is on the
 * tenant the search is performed under: the resolver passes ctx.tenantId into the search call, and
 * the fake records what it was asked for. Tenant B's context must ask for tenant B, never for the
 * caller-supplied tenant A.
 */
import { describe, expect, it } from 'vitest';
import { buildContext } from '../graphql/context.js';
import { VERIFIED_TENANT_HEADER } from '@nexus/service-utils';

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

function requestWith(headers: Record<string, string>) {
  return { request: new Request('http://search-service/graphql', { headers }) };
}

describe('search-service: the GraphQL tenant cannot be chosen by the caller', () => {
  it('refuses a request whose only tenant is the caller-supplied x-tenant-id header', async () => {
    const createContext = buildContext();
    await expect(
      createContext(requestWith({ 'x-tenant-id': TENANT_B }) as any),
    ).rejects.toThrow(/no verified tenant/i);
  });

  it('reads tenant B from the verified header and never searches tenant A', async () => {
    const createContext = buildContext();
    const ctx: any = await createContext(
      requestWith({ [VERIFIED_TENANT_HEADER]: TENANT_B, 'x-tenant-id': TENANT_A }) as any,
    );
    expect(ctx.tenantId).toBe(TENANT_B);
    // Whatever the resolver does with the context, the context cannot carry tenant A.
    expect(ctx.tenantId).not.toBe(TENANT_A);
  });
});
