import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildContext } from '../graphql/context.js';

/**
 * The approval-service GraphQL context took the tenant from the `x-tenant-id` header and the user
 * from the unverified body of the bearer token. It never read the token's tenant at all, which is
 * why "prefer the token to the header" would not have been a fix: a request with a valid token and
 * no header came out tenantless, and every resolver that filters on the tenant then saw none.
 *
 * Posture: context factory only, no database and no route. It proves which tenant the context
 * reports for a given pair of headers. It does not prove what any resolver then does with it.
 */

const SECRET = 'approval-test-secret';
process.env.JWT_SECRET = SECRET;
process.env.AUTH_JWKS_URL = '';

function b64url(input: Buffer | string) {
  return Buffer.from(input).toString('base64url');
}

function signToken(payload: Record<string, unknown>, secret = SECRET) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...payload }));
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

const createContext = buildContext({});

function headers(extra: Record<string, string>) {
  return new Request('http://approval/graphql', { headers: extra });
}

describe('approval-service GraphQL context', () => {
  it('takes the tenant from the verified token, not from a disagreeing header', async () => {
    const token = signToken({ sub: 'user-A', tenantId: 'tenant-A' });
    const ctx = await createContext({
      request: headers({ authorization: `Bearer ${token}`, 'x-tenant-id': 'tenant-B' }),
    });
    expect(ctx.tenantId).toBe('tenant-A');
    expect(ctx.userId).toBe('user-A');
  });

  it('takes the tenant from the token when there is no header at all', async () => {
    // The case that made this a missing code path rather than a precedence bug: the old context
    // read no tenant from the token, so a perfectly good request with no header had no tenant.
    const token = signToken({ sub: 'user-A', tenantId: 'tenant-A' });
    const ctx = await createContext({ request: headers({ authorization: `Bearer ${token}` }) });
    expect(ctx.tenantId).toBe('tenant-A');
    expect(ctx.userId).toBe('user-A');
  });

  it('ignores the header entirely when there is no token', async () => {
    const ctx = await createContext({ request: headers({ 'x-tenant-id': 'tenant-B' }) });
    expect(ctx.tenantId).toBeNull();
    expect(ctx.userId).toBeNull();
  });

  it('does not fall back to the header when the token has expired', async () => {
    const expired = signToken({ sub: 'user-A', tenantId: 'tenant-A', exp: Math.floor(Date.now() / 1000) - 60 });
    const ctx = await createContext({
      request: headers({ authorization: `Bearer ${expired}`, 'x-tenant-id': 'tenant-B' }),
    });
    expect(ctx.tenantId).toBeNull();
    expect(ctx.userId).toBeNull();
  });

  it('ignores the header when the token signature does not verify', async () => {
    const forged = signToken({ sub: 'user-A', tenantId: 'tenant-A' }, 'wrong-secret');
    const ctx = await createContext({
      request: headers({ authorization: `Bearer ${forged}`, 'x-tenant-id': 'tenant-B' }),
    });
    expect(ctx.tenantId).toBeNull();
    expect(ctx.userId).toBeNull();
  });
});
