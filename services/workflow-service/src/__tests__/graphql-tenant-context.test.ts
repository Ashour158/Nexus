/**
 * workflow-service GraphQL context: the tenant comes from the server, not the caller.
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
import { VERIFIED_USER_HEADER } from '@nexus/service-utils';

const create = () => buildContext({} as any);

describe('workflow-service GraphQL context', () => {
  it('refuses a request whose tenant the server did not verify', async () => {
    const request = new Request('http://workflow/graphql', {
      headers: { 'x-tenant-id': 'tenant-b' },
    });
    await expect(create()({ request })).rejects.toThrow(/no verified tenant/);
  });

  it('requires a verified user even when the tenant has been verified', async () => {
    const request = new Request('http://workflow/graphql', {
      headers: { 'x-user-id': 'user-b', [VERIFIED_TENANT_HEADER]: 'tenant-a' },
    });
    await expect(create()({ request })).rejects.toThrow(/no verified user/);
  });

  it('uses the server-verified tenant and user and ignores caller headers', async () => {
    const request = new Request('http://workflow/graphql', {
      headers: {
        'x-tenant-id': 'tenant-b', 'x-user-id': 'user-b',
        [VERIFIED_TENANT_HEADER]: 'tenant-a', [VERIFIED_USER_HEADER]: 'user-a',
      },
    });
    const ctx = await create()({ request });
    expect(ctx.tenantId).toBe('tenant-a');
    expect(ctx.userId).toBe('user-a');
  });
});
