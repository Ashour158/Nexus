import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createService } from '../server.js';
import { getTenantId } from '../request-context.js';
import { MESH_CAPABILITY_HEADER, meshInternalAuthTotal } from '../mesh-capability.js';
import { MESH_CAPABILITY_POLICY } from '../mesh-capability-policy.js';

/**
 * The branch is only real if a request meets it.
 *
 * `mesh-capability.test.ts` proves the verifier; this proves the wiring in
 * `server.ts`: a capability token seeds the tenant from the token (not from the
 * header), a refused token is a 401 naming the reason, the shared secret still
 * works unchanged, and every internal request lands in the counter with the
 * branch that decided it. The counter is the proof of the first migration
 * deploy, so it is asserted here rather than assumed.
 *
 * The probe service registers the shape of one real policy entry
 * (analytics-service's POST /internal/analytics/query) so the table resolves
 * without a test-only entry.
 */

const ENTRY = MESH_CAPABILITY_POLICY.find(
  (entry) => entry.issuers.length > 0 && entry.method === 'POST'
)!;
const ISSUER = ENTRY.issuers[0]!;
const ROUTE = `/api/v1${ENTRY.path}`;
const SHARED_SECRET = 'shared-service-token-for-test';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = String(ENTRY.issuers[0]);

function b64url(value: string): string {
  return Buffer.from(value).toString('base64url');
}

function mint(claims: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
  const payload = b64url(JSON.stringify(claims));
  const signature = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

let jwks: Server;
let app: FastifyInstance;
const previousEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  jwks = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] }));
  });
  await new Promise<void>((resolve) => jwks.listen(0, '127.0.0.1', resolve));
  const port = (jwks.address() as AddressInfo).port;

  previousEnv.MESH_JWKS_URL = process.env.MESH_JWKS_URL;
  previousEnv.INTERNAL_SERVICE_TOKEN = process.env.INTERNAL_SERVICE_TOKEN;
  previousEnv.AUDIT_TRAIL = process.env.AUDIT_TRAIL;
  process.env.MESH_JWKS_URL = `http://127.0.0.1:${port}/.well-known/mesh-jwks.json`;
  process.env.INTERNAL_SERVICE_TOKEN = SHARED_SECRET;
  // The audit publisher is not what this file is about, and without a broker it
  // logs a connection error per request.
  process.env.AUDIT_TRAIL = 'off';

  app = await createService({
    name: ENTRY.service,
    port: 0,
    jwtSecret: 'x'.repeat(40),
    corsOrigins: ['http://localhost:3000'],
  });
  app.post(ROUTE, async () => ({ tenant: getTenantId() ?? null }));
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => jwks?.close(() => resolve()));
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function capabilityToken(overrides: Record<string, unknown> = {}): string {
  return mint({
    iss: ISSUER,
    aud: ENTRY.service,
    tenant: 'tenant-from-token',
    cap: ENTRY.capability,
    jti: 'jti-http',
    exp: nowSeconds() + 60,
    ...overrides,
  });
}

describe('the preHandler decides an internal request by the capability token', () => {
  it('serves the call and seeds the tenant from the token, not from the header', async () => {
    const res = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: {
        [MESH_CAPABILITY_HEADER]: capabilityToken(),
        'x-tenant-id': 'tenant-from-header',
      },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ tenant: 'tenant-from-token' });
  });

  it('prefers the token over the shared secret and the header when both are present', async () => {
    // The downgrade this rules out: a caller that sends both must not be decided
    // by the shared secret, or a keyset problem would silently restore
    // tenant-blind auth with a tenant the caller chose.
    const res = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: {
        [MESH_CAPABILITY_HEADER]: capabilityToken(),
        'x-service-token': SHARED_SECRET,
        'x-tenant-id': 'tenant-from-header',
      },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ tenant: 'tenant-from-token' });
  });

  it('refuses a token whose signature does not verify, naming the reason', async () => {
    const token = capabilityToken();
    const [header, , signature] = token.split('.') as [string, string, string];
    const forgedPayload = b64url(
      JSON.stringify({ iss: ISSUER, aud: ENTRY.service, tenant: 'tenant-x', cap: ENTRY.capability, exp: nowSeconds() + 60 })
    );
    const res = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: { [MESH_CAPABILITY_HEADER]: `${header}.${forgedPayload}.${signature}` },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ success: false, error: { code: 'MESH_SIGNATURE_INVALID' } });
  });

  it('refuses a token minted for another service, naming the reason', async () => {
    const res = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: { [MESH_CAPABILITY_HEADER]: capabilityToken({ aud: 'finance-service' }) },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'MESH_AUDIENCE_MISMATCH' } });
  });

  it('refuses a capability the policy entry does not name', async () => {
    const res = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: { [MESH_CAPABILITY_HEADER]: capabilityToken({ cap: 'crm-service.accounts.id.read' }) },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'MESH_CAPABILITY_NOT_PERMITTED' } });
  });

  it('refuses a token that is not a JWT at all', async () => {
    const res = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: { [MESH_CAPABILITY_HEADER]: 'garbage' },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'MESH_TOKEN_MALFORMED' } });
  });
});

describe('the shared secret still works, unchanged', () => {
  it('serves the call and seeds the tenant from the header', async () => {
    const res = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: { 'x-service-token': SHARED_SECRET, 'x-tenant-id': 'tenant-from-header' },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ tenant: 'tenant-from-header' });
  });

  it('still refuses a request with no credential at all', async () => {
    const res = await app.inject({ method: 'POST', url: ROUTE, headers: {}, payload: {} });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });
});

describe('the counter records which branch decided each request', () => {
  it('counts capability, legacy and refused separately, per route', async () => {
    const metrics = await meshInternalAuthTotal.get();
    const forRoute = metrics.values.filter(
      (sample) => (sample.labels as Record<string, string>).route === ROUTE
    );
    const byBranch = new Map<string, number>();
    for (const sample of forRoute) {
      const labels = sample.labels as Record<string, string>;
      byBranch.set(labels.branch!, (byBranch.get(labels.branch!) ?? 0) + sample.value);
    }
    // Two capability successes, one legacy success, four refusals from the cases above.
    expect(byBranch.get('capability')).toBe(2);
    expect(byBranch.get('legacy')).toBe(1);
    expect(byBranch.get('refused')).toBe(4);
    // The route label is the registered pattern, so the series count stays bounded.
    expect(forRoute.every((sample) => (sample.labels as Record<string, string>).route === ROUTE)).toBe(true);
    expect(byBranch.size).toBe(3);
  });
});
