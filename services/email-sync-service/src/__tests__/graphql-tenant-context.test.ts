/**
 * email-sync-service GraphQL context: the tenant comes from the server, not the caller.
 *
 * The context used to take tenantId from the caller's x-tenant-id header, and the
 * resolvers filter on it. This service has no tenant extension and no
 * tenant-scoped client behind that filter, so the header alone decided which
 * tenant's rows a query returned. Two assertions: a request carrying only the
 * caller's header is refused, and a request carrying both uses the server's value.
 *
 * What it does not cover: the route handler that sets the verified header (these
 * call the context directly), and the row-level policies, which are per-service
 * conversion work.
 */
import { describe, expect, it } from 'vitest';
import { buildContext, VERIFIED_TENANT_HEADER } from '../graphql/context.js';

const create = () => buildContext({} as any);

describe('email-sync-service GraphQL context', () => {
  it('refuses a request whose tenant the server did not verify', async () => {
    const request = new Request('http://email-sync/graphql', {
      headers: { 'x-tenant-id': 'tenant-b' },
    });
    await expect(create()({ request })).rejects.toThrow(/no verified tenant/);
  });

  it('uses the server-verified tenant and ignores the caller header', async () => {
    const request = new Request('http://email-sync/graphql', {
      headers: { 'x-tenant-id': 'tenant-b', [VERIFIED_TENANT_HEADER]: 'tenant-a' },
    });
    const ctx = await create()({ request });
    expect(ctx.tenantId).toBe('tenant-a');
  });
});
