import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildContext } from '../graphql/context.js';
import { applyVerifiedPrincipal, VERIFIED_TENANT_HEADER, VERIFIED_USER_HEADER } from '@nexus/service-utils';

/**
 * approval-service: the GraphQL tenant cannot be chosen by the caller.
 *
 * This file began as main's test for the context that verified the token itself (31d1f6c9) and
 * returned a null tenant when it could not. The design moved: verification now happens in the route
 * handler and the context reads the verified principal it leaves on the request, so the same three
 * guarantees are asserted in the new shape.
 *
 * The one visible contract change, deliberate: a request with no verified tenant is REFUSED rather
 * than given a null tenant. A null tenant relies on every resolver remembering to check it, and a
 * resolver that forgets reads every row; a refusal cannot be forgotten.
 */

const SECRET = 'approval-context-test-secret-32-chars';
process.env.JWT_SECRET = SECRET;
process.env.AUTH_JWKS_URL = '';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

function sign(payload: Record<string, unknown>, secret = SECRET) {
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ exp: Math.floor(Date.now() / 1000) + 3600, ...payload });
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

const createContext = buildContext({} as never);

function request(headers: Record<string, string>) {
  return { request: new Request('http://approval-service/graphql', { headers }) } as never;
}

describe('approval-service: the GraphQL tenant cannot be chosen by the caller', () => {
  it('refuses a request with no token, even when it names a tenant in x-tenant-id', async () => {
    await expect(createContext(request({ 'x-tenant-id': 'tenant-b' }))).rejects.toThrow(/no verified tenant/i);
  });

  it('refuses a forged token', async () => {
    const forged = sign({ sub: 'user-a', tenantId: 'tenant-a' }, 'not-the-secret');
    await expect(
      createContext(request({ authorization: `Bearer ${forged}`, 'x-tenant-id': 'tenant-b' })),
    ).rejects.toThrow(/no verified tenant/i);
  });

  it('refuses an expired token', async () => {
    const expired = sign({ sub: 'user-a', tenantId: 'tenant-a', exp: Math.floor(Date.now() / 1000) - 60 });
    await expect(
      createContext(request({ authorization: `Bearer ${expired}`, 'x-tenant-id': 'tenant-b' })),
    ).rejects.toThrow(/no verified tenant/i);
  });

  it('reads tenant B from the verified principal and ignores x-tenant-id naming tenant A', async () => {
    // What the route handler leaves behind after verifying a token for tenant B.
    const headers: Record<string, string> = { 'x-tenant-id': 'tenant-a' };
    applyVerifiedPrincipal({ headers } as never, { userId: 'user-b', tenantId: 'tenant-b' });
    expect(headers[VERIFIED_TENANT_HEADER]).toBe('tenant-b');
    expect(headers[VERIFIED_USER_HEADER]).toBe('user-b');

    const ctx: any = await createContext(request(headers));
    expect(ctx.tenantId).toBe('tenant-b');
    // `userId` is deliberately NOT asserted here: this branch moves the TENANT to the verified
    // principal, and the user id still comes from the token body until the slice that retires that
    // decode. Asserting it here would be asserting a guarantee this change does not make.
  });
});
