import { createPublicKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MESH_CAPABILITY_HEADER,
  MeshCapabilityError,
  meshKeysetUrl,
  verifyMeshCapabilityToken,
  meshKidBelongsToIssuer,
  type MeshCapabilityErrorCode,
} from '../mesh-capability.js';
import { MESH_CAPABILITY_POLICY } from '../mesh-capability-policy.js';

/**
 * The verifier is where a token either means something or does not. These cases
 * cover each way it can fail, because the failure that matters is not a forged
 * signature (that is the easy one) but a valid token presented for the wrong
 * service, the wrong route, the wrong capability, or by a caller the policy
 * table never allowed.
 */

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

/** The one entry in the table that names an issuer, used as the happy path. */
const OPEN_ENTRY = MESH_CAPABILITY_POLICY.find((entry) => entry.issuers.length > 0)!;
const CLOSED_ENTRY = MESH_CAPABILITY_POLICY.find((entry) => entry.issuers.length === 0)!;

function b64url(value: string): string {
  return Buffer.from(value).toString('base64url');
}

function mint(
  claims: Record<string, unknown>,
  options: { kid?: string | null; alg?: string; tamper?: boolean } = {}
): string {
  const header: Record<string, unknown> = { alg: options.alg ?? 'RS256', typ: 'JWT' };
  if (options.kid !== null) header.kid = options.kid ?? String(claims.iss);
  const headerB64 = b64url(JSON.stringify(header));
  const payloadB64 = b64url(JSON.stringify(claims));
  const signature = cryptoSign('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`), privateKey).toString(
    'base64url'
  );
  if (options.tamper) {
    // Same signature, different claims: the only way to tell is to verify it.
    const otherPayload = b64url(JSON.stringify({ ...claims, tenant: 'tenant-attacker' }));
    return `${headerB64}.${otherPayload}.${signature}`;
  }
  return `${headerB64}.${payloadB64}.${signature}`;
}

const now = (): number => Math.floor(Date.now() / 1000);

function claimsFor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: OPEN_ENTRY.issuers[0],
    aud: OPEN_ENTRY.service,
    tenant: 'tenant-a',
    cap: OPEN_ENTRY.capability,
    jti: 'jti-1',
    exp: now() + 60,
    ...overrides,
  };
}

const resolveKey = async (): Promise<string> => PUBLIC_PEM;

async function expectCode(promise: Promise<unknown>, code: MeshCapabilityErrorCode): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(MeshCapabilityError);
  await promise.catch((error: MeshCapabilityError) => {
    expect(error.code).toBe(code);
  });
}

describe('verifyMeshCapabilityToken', () => {
  it('returns the signed identity for a valid token', async () => {
    const principal = await verifyMeshCapabilityToken(mint(claimsFor()), {
      service: OPEN_ENTRY.service,
      method: OPEN_ENTRY.method,
      path: OPEN_ENTRY.path,
      resolveKey,
    });
    expect(principal).toEqual({
      issuer: OPEN_ENTRY.issuers[0],
      tenant: 'tenant-a',
      capability: OPEN_ENTRY.capability,
      jti: 'jti-1',
    });
  });

  it('resolves the same route from a full request path', async () => {
    const principal = await verifyMeshCapabilityToken(mint(claimsFor()), {
      service: OPEN_ENTRY.service,
      method: OPEN_ENTRY.method,
      path: `/api/v1${OPEN_ENTRY.path}`,
      resolveKey,
    });
    expect(principal.tenant).toBe('tenant-a');
  });

  it('refuses a token minted for another service', async () => {
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor({ aud: 'some-other-service' })), {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
        resolveKey,
      }),
      'MESH_AUDIENCE_MISMATCH'
    );
  });

  it('refuses an expired token', async () => {
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor({ exp: now() - 60 })), {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
        resolveKey,
      }),
      'MESH_TOKEN_EXPIRED'
    );
  });

  it('refuses a token with no expiry', async () => {
    const claims = claimsFor();
    delete claims.exp;
    await expectCode(
      verifyMeshCapabilityToken(mint(claims), {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
        resolveKey,
      }),
      'MESH_TOKEN_EXPIRED'
    );
  });

  it('refuses a token whose claims were changed after signing', async () => {
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor(), { tamper: true }), {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
        resolveKey,
      }),
      'MESH_SIGNATURE_INVALID'
    );
  });

  it('refuses a symmetric algorithm', async () => {
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor(), { alg: 'HS256' }), {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
        resolveKey,
      }),
      'MESH_SIGNATURE_INVALID'
    );
  });

  it('refuses a token with no key id', async () => {
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor(), { kid: null }), {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
        resolveKey,
      }),
      'MESH_SIGNATURE_INVALID'
    );
  });

  it('refuses a token for a different capability on the same route', async () => {
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor({ cap: `${OPEN_ENTRY.capability}.extra` })), {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
        resolveKey,
      }),
      'MESH_CAPABILITY_NOT_PERMITTED'
    );
  });

  it('refuses an issuer the policy entry does not list', async () => {
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor({ iss: 'crm-service' })), {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
        resolveKey,
      }),
      'MESH_CAPABILITY_NOT_PERMITTED'
    );
  });

  it('refuses every issuer for an entry with no issuers', async () => {
    await expectCode(
      verifyMeshCapabilityToken(
        mint(
          claimsFor({
            iss: 'crm-service',
            aud: CLOSED_ENTRY.service,
            cap: CLOSED_ENTRY.capability,
          })
        ),
        {
          service: CLOSED_ENTRY.service,
          method: CLOSED_ENTRY.method,
          path: CLOSED_ENTRY.path,
          resolveKey,
        }
      ),
      'MESH_CAPABILITY_NOT_PERMITTED'
    );
  });

  it('refuses a route with no policy entry', async () => {
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor({ aud: 'crm-service' })), {
        service: 'crm-service',
        method: 'GET',
        path: '/internal/no-such-route',
        resolveKey,
      }),
      'MESH_ROUTE_UNMAPPED'
    );
  });

  it('refuses a token that is not a three-part JWT', async () => {
    await expectCode(
      verifyMeshCapabilityToken('not-a-jwt', {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
        resolveKey,
      }),
      'MESH_TOKEN_MALFORMED'
    );
  });
});

describe('a broken keyset refuses rather than falling back', () => {
  const previous = process.env.MESH_JWKS_URL;

  beforeAll(() => {
    delete process.env.MESH_JWKS_URL;
  });

  afterAll(() => {
    if (previous === undefined) delete process.env.MESH_JWKS_URL;
    else process.env.MESH_JWKS_URL = previous;
  });

  it('reports the keyset as unconfigured when MESH_JWKS_URL is unset', async () => {
    expect(meshKeysetUrl()).toBe('');
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor()), {
        service: OPEN_ENTRY.service,
        method: OPEN_ENTRY.method,
        path: OPEN_ENTRY.path,
      }),
      'MESH_KEY_UNCONFIGURED'
    );
  });

  it('is not rescued by a valid shared service token', async () => {
    // The point of the branch: a request that presents a capability token is
    // decided by that token alone. A configured shared secret must not make an
    // unverifiable capability token acceptable.
    const previousToken = process.env.INTERNAL_SERVICE_TOKEN;
    process.env.INTERNAL_SERVICE_TOKEN = 'shared-secret-value';
    try {
      await expectCode(
        verifyMeshCapabilityToken(mint(claimsFor()), {
          service: OPEN_ENTRY.service,
          method: OPEN_ENTRY.method,
          path: OPEN_ENTRY.path,
        }),
        'MESH_KEY_UNCONFIGURED'
      );
    } finally {
      if (previousToken === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
      else process.env.INTERNAL_SERVICE_TOKEN = previousToken;
    }
  });
});

describe('header constant', () => {
  it('is distinct from the shared-secret header', () => {
    expect(MESH_CAPABILITY_HEADER).toBe('x-mesh-capability');
    expect(MESH_CAPABILITY_HEADER).not.toBe('x-service-token');
  });

  it('publishes a key the test can derive from the private key', () => {
    expect(createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString()).toBe(PUBLIC_PEM);
  });
});

describe('key id to issuer binding', () => {
  const entry = {
    service: OPEN_ENTRY.service,
    method: OPEN_ENTRY.method,
    path: OPEN_ENTRY.path,
    resolveKey,
  };
  const other = MESH_CAPABILITY_POLICY.flatMap((e) => e.issuers).find((i) => i !== OPEN_ENTRY.issuers[0]);

  it('refuses a token signed under one service key that claims another service as issuer', async () => {
    // The signature is valid and the claimed issuer is allowed for this route.
    // Only the key id says the token came from somebody else.
    const token = mint(claimsFor(), { kid: 'some-other-service' });
    await expectCode(verifyMeshCapabilityToken(token, entry), 'MESH_KEY_ISSUER_MISMATCH');
    if (other) {
      const swapped = mint(claimsFor(), { kid: other });
      await expectCode(verifyMeshCapabilityToken(swapped, entry), 'MESH_KEY_ISSUER_MISMATCH');
    }
  });

  it('accepts the issuer name and a rotation suffix, and nothing that merely starts with it', async () => {
    const issuer = String(OPEN_ENTRY.issuers[0]);
    await expect(verifyMeshCapabilityToken(mint(claimsFor(), { kid: issuer }), entry)).resolves.toBeTruthy();
    await expect(verifyMeshCapabilityToken(mint(claimsFor(), { kid: `${issuer}:2` }), entry)).resolves.toBeTruthy();
    await expectCode(
      verifyMeshCapabilityToken(mint(claimsFor(), { kid: `${issuer}-evil` }), entry),
      'MESH_KEY_ISSUER_MISMATCH'
    );
    expect(meshKidBelongsToIssuer('a', '')).toBe(false);
  });
});
