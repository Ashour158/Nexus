import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearMeshMinterCaches,
  createMeshTokenMinter,
  mintMeshCapabilityToken,
  resolveLocalJwksPublicKey,
} from '../mesh-minter.js';
import { MeshCapabilityError, verifyMeshCapabilityToken } from '../mesh-capability.js';
import { MESH_CAPABILITY_POLICY } from '../mesh-capability-policy.js';

describe('Mesh D2 RS256 minter + local JWKS roundtrip', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearMeshMinterCaches();
    delete process.env.MESH_JWKS_FILE;
    delete process.env.MESH_PRIVATE_KEY_PATH;
    delete process.env.MESH_PRIVATE_KEY_PEM;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeKeyFixture(issuer: string, kid = issuer) {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid, use: 'sig', alg: 'RS256' };
    const dir = mkdtempSync(join(tmpdir(), 'nexus-mesh-minter-'));
    tempDirs.push(dir);
    const jwksPath = join(dir, 'mesh-jwks.json');
    const keyPath = join(dir, `${issuer}.pem`);
    writeFileSync(jwksPath, JSON.stringify({ keys: [jwk] }), 'utf8');
    writeFileSync(keyPath, privatePem, 'utf8');
    return { privatePem, jwksPath, keyPath };
  }

  it('mints and verifies a valid capability token end-to-end using mounted local JWKS', async () => {
    const entry = MESH_CAPABILITY_POLICY.find((e) => e.issuers.length > 0);
    expect(entry).toBeDefined();
    const issuer = entry!.issuers[0]!;
    const { keyPath, jwksPath } = makeKeyFixture(issuer, `${issuer}:v2`);
    process.env.MESH_PRIVATE_KEY_PATH = keyPath;
    process.env.MESH_JWKS_FILE = jwksPath;

    const token = mintMeshCapabilityToken({
      issuer,
      kid: `${issuer}:v2`,
      audience: entry!.service,
      tenantId: 'tenant-123',
      capability: entry!.capability,
      subject: 'user-42',
    });

    const principal = await verifyMeshCapabilityToken(token, {
      service: entry!.service,
      method: entry!.method,
      path: entry!.path,
    });

    expect(principal.issuer).toBe(issuer);
    expect(principal.tenant).toBe('tenant-123');
    expect(principal.capability).toBe(entry!.capability);
    expect(principal.subject).toBe('user-42');
    expect(principal.jti).toBeTruthy();
  });

  it('refuses to mint when kid does not belong to issuer', () => {
    const { privatePem } = makeKeyFixture('crm-service');
    expect(() =>
      mintMeshCapabilityToken({
        issuer: 'crm-service',
        kid: 'finance-service',
        audience: 'auth-service',
        tenantId: 't-1',
        capability: 'auth.users.read',
        privateKeyPem: privatePem,
      })
    ).toThrow(MeshCapabilityError);
  });

  it('caches minted tokens until half-TTL and re-mints afterwards', () => {
    const { privatePem, jwksPath } = makeKeyFixture('planning-service');
    let now = 1_700_000_000;
    const minter = createMeshTokenMinter({
      issuer: 'planning-service',
      privateKeyPem: privatePem,
      ttlSeconds: 60,
      nowSeconds: () => now,
    });

    const t1 = minter.mint({ audience: 'analytics-service', tenantId: 't1', capability: 'analytics.revenue.read' });
    now += 20;
    const t2 = minter.mint({ audience: 'analytics-service', tenantId: 't1', capability: 'analytics.revenue.read' });
    expect(t2).toBe(t1);

    now += 15; // past half-TTL (30s)
    const t3 = minter.mint({ audience: 'analytics-service', tenantId: 't1', capability: 'analytics.revenue.read' });
    expect(t3).not.toBe(t1);

    const pem = resolveLocalJwksPublicKey(jwksPath, t3);
    expect(pem).toContain('BEGIN PUBLIC KEY');
  });
});
