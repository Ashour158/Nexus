import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildContext } from '../graphql/context.js';

/**
 * The deals-service GraphQL context used to start `tenantId` from the `x-tenant-id` header and fall
 * back to it whenever the token carried no tenant claim (`payload.tenantId ?? tenantId`). The token
 * itself was verified, so this looked safe, but the fallback let a caller with a valid token for one
 * tenant — or a token with no tenant claim at all — choose the tenant every resolver filtered on.
 * crm-service/src/graphql/context.ts:28-30 documents the same removal; this holds deals to it.
 *
 * Posture: context factory only, no database and no route. It proves which tenant the context
 * reports for a given pair of headers. It does not prove what any resolver then does with it.
 */

const SECRET = 'deals-test-secret';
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
  return new Request('http://deals/graphql', { headers: extra });
}

describe('deals-service GraphQL context', () => {
  it('takes the tenant from the verified token, not from a disagreeing header', async () => {
    const token = signToken({ sub: 'user-A', tenantId: 'tenant-A' });
    const ctx = await createContext({
      request: headers({ authorization: `Bearer ${token}`, 'x-tenant-id': 'tenant-B' }),
    });
    expect(ctx.tenantId).toBe('tenant-A');
    expect(ctx.userId).toBe('user-A');
  });

  it('does not fall back to the header when the token has no tenant claim', async () => {
    const token = signToken({ sub: 'user-A' });
    const ctx = await createContext({
      request: headers({ authorization: `Bearer ${token}`, 'x-tenant-id': 'tenant-B' }),
    });
    expect(ctx.tenantId).toBeNull();
  });

  it('ignores the header entirely when there is no token', async () => {
    const ctx = await createContext({ request: headers({ 'x-tenant-id': 'tenant-B' }) });
    expect(ctx.tenantId).toBeNull();
    expect(ctx.userId).toBeNull();
  });

  it('does not fall back to the header when the token has expired', async () => {
    // The case a reader will not think of: the token is genuinely signed, so nothing looks forged,
    // but it is past `exp`. verifyBearerToken returns null and the old code then kept the header,
    // which meant an expired session still chose the tenant.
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
  });

  it('keeps the claims it does read from a verified token', async () => {
    const token = signToken({ sub: 'user-A', tenantId: 'tenant-A', permissions: ['deals.read'], roles: ['sales'] });
    const ctx = await createContext({ request: headers({ authorization: `Bearer ${token}` }) });
    expect(ctx.tenantId).toBe('tenant-A');
    expect(ctx.permissions).toEqual(['deals.read']);
    expect(ctx.roles).toEqual(['sales']);
  });
});
