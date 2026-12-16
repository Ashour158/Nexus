import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applyVerifiedPrincipal,
  requireGraphQLPrincipal,
  requireVerifiedTenant,
  requireVerifiedUser,
  VERIFIED_TENANT_HEADER,
  VERIFIED_USER_HEADER,
} from '../graphql-principal.js';

/**
 * The guard every non-auth service now runs in front of its /graphql route.
 *
 * The case this file exists for is the second one: a token whose body has been edited and whose
 * shape is right. The old contexts read `sub` and `tenantId` out of exactly that - base64-decode
 * the middle segment, JSON.parse, trust it - so a caller could write any identity it liked and the
 * only thing standing between it and another tenant's rows was a header it also chose. Nothing
 * below is about a missing token; a missing token was already refused by the JWT preHandler. This
 * is about a token that verifies to nothing and was believed anyway.
 */

const SECRET = 'graphql-principal-test-secret-32-chars';
process.env.JWT_SECRET = SECRET;
process.env.AUTH_JWKS_URL = '';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

function sign(payload: Record<string, unknown>, secret = SECRET) {
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ exp: Math.floor(Date.now() / 1000) + 3600, ...payload });
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function request(headers: Record<string, string>) {
  return { headers: { get: (n: string) => headers[n.toLowerCase()] ?? null } };
}

describe('requireGraphQLPrincipal', () => {
  it('refuses a request with no token at all', async () => {
    await expect(requireGraphQLPrincipal(request({}))).rejects.toMatchObject({
      extensions: { code: 'UNAUTHENTICATED' },
    });
  });

  it('refuses a token whose body was edited but whose shape is valid', async () => {
    const genuine = sign({ sub: 'user-a', tenantId: 'tenant-a' });
    const [header, , sig] = genuine.split('.');
    const tampered = `${header}.${b64({ sub: 'user-a', tenantId: 'tenant-b', exp: Math.floor(Date.now() / 1000) + 3600 })}.${sig}`;
    // The shape is right, the payload says tenant-b, and the signature is for a different payload.
    await expect(requireGraphQLPrincipal(request({ authorization: `Bearer ${tampered}` }))).rejects.toMatchObject({
      extensions: { code: 'UNAUTHENTICATED' },
    });
  });

  it('refuses a token signed with the wrong secret', async () => {
    const forged = sign({ sub: 'user-a', tenantId: 'tenant-b' }, 'not-the-secret');
    await expect(requireGraphQLPrincipal(request({ authorization: `Bearer ${forged}` }))).rejects.toMatchObject({
      extensions: { code: 'UNAUTHENTICATED' },
    });
  });

  it('refuses a verified token that carries no tenant', async () => {
    const token = sign({ sub: 'user-a' });
    await expect(requireGraphQLPrincipal(request({ authorization: `Bearer ${token}` }))).rejects.toMatchObject({
      extensions: { code: 'UNAUTHENTICATED' },
    });
  });

  it('accepts a genuine token and returns both halves of the principal', async () => {
    const token = sign({ sub: 'user-a', tenantId: 'tenant-a' });
    await expect(requireGraphQLPrincipal(request({ authorization: `Bearer ${token}` }))).resolves.toEqual({
      userId: 'user-a',
      tenantId: 'tenant-a',
    });
  });
});

describe('the context reads only what the handler put on the request', () => {
  it('refuses when the handler set nothing, whatever the caller sent', () => {
    expect(() => requireVerifiedTenant(request({ 'x-tenant-id': 'tenant-b' }))).toThrow(/no verified tenant/i);
    expect(() => requireVerifiedUser(request({ 'x-user-id': 'user-b' }))).toThrow(/no verified user/i);
  });

  it('overwrites a caller-supplied header with the verified principal', () => {
    const headers: Record<string, unknown> = { 'x-tenant-id': 'tenant-b', [VERIFIED_TENANT_HEADER]: 'tenant-b' };
    const req = { raw: { headers } };
    applyVerifiedPrincipal(req, { userId: 'user-a', tenantId: 'tenant-a' });
    const ctx = { headers: { get: (n: string) => (headers[n] as string) ?? null } };
    expect(requireVerifiedTenant(ctx)).toBe('tenant-a');
    expect(requireVerifiedUser(ctx)).toBe('user-a');
  });
});

/**
 * The two request shapes a caller can hand these helpers: a Fetch request (Headers with `.get`)
 * and a Fastify request (a plain IncomingHttpHeaders map). They disagree about case in a way that
 * is silent - `Headers.get` is case-insensitive, Fastify's keys are lowercased - so the same
 * token has to produce the same principal through both, and a mixed-case header has to be found
 * in the plain map.
 */
function fastifyRequest(headers: Record<string, string>) {
  // Fastify lowercases header names on the way in; this models that, not a caller's choice.
  const map: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) map[k.toLowerCase()] = v;
  return { headers: map };
}

describe('one helper, both request shapes', () => {
  const token = sign({ sub: 'user-1', tenantId: 'tenant-b' });

  it('resolves the same principal from a Fetch-shaped and a Fastify-shaped request', async () => {
    const viaFetch = await requireGraphQLPrincipal(request({ authorization: `Bearer ${token}` }));
    const viaFastify = await requireGraphQLPrincipal(fastifyRequest({ Authorization: `Bearer ${token}` }));
    expect(viaFastify).toEqual(viaFetch);
    expect(viaFastify).toEqual({ userId: 'user-1', tenantId: 'tenant-b' });
  });

  it('finds a header written in another case in the plain map', () => {
    const plain = { headers: { 'X-Nexus-Verified-Tenant': 'tenant-b' } };
    expect(requireVerifiedTenant(plain)).toBe('tenant-b');
    expect(requireVerifiedTenant({ headers: { [VERIFIED_TENANT_HEADER]: 'tenant-b' } })).toBe('tenant-b');
  });

  it('refuses a missing header the same way in both shapes', async () => {
    const code = (e: unknown) => (e as { extensions?: { code?: string } }).extensions?.code;
    await expect(requireGraphQLPrincipal(request({}))).rejects.toMatchObject({ extensions: { code: 'UNAUTHENTICATED' } });
    await expect(requireGraphQLPrincipal(fastifyRequest({}))).rejects.toMatchObject({ extensions: { code: 'UNAUTHENTICATED' } });
    expect(() => requireVerifiedTenant({ headers: {} })).toThrow(/no verified tenant/);
    expect(code(new Error('x'))).toBeUndefined();
  });
});
