import { execFileSync } from 'node:child_process';
import { createPrivateKey, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MeshCapabilityError, verifyMeshCapabilityToken } from '../mesh-capability.js';
import { MESH_CAPABILITY_POLICY } from '../mesh-capability-policy.js';

/**
 * The keys scripts/prod/mesh-keys.sh writes are only worth having if D1's
 * verifier accepts them. So this runs the real script into a temp directory,
 * serves the jwks.json it wrote over HTTP, points MESH_JWKS_URL at it, and
 * verifies tokens signed with the generated private keys through the default
 * key resolver, the same path a callee takes in production.
 */

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCRIPT = join(REPO, 'scripts/prod/mesh-keys.sh');
const ISSUERS_SCRIPT = join(REPO, 'scripts/prod/mesh-issuers.sh');

// finance-service is the issuer the policy table names for document-service's html-to-pdf.
const ENTRY = MESH_CAPABILITY_POLICY.find((e) => e.issuers.includes('finance-service'))!;
const FINANCE = 'finance-service';
const REPORTING = 'reporting-service';

let dir: string;
let server: Server;
let previousUrl: string | undefined;

const b64url = (v: string): string => Buffer.from(v).toString('base64url');
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

function privateKeyOf(service: string) {
  return createPrivateKey(readFileSync(join(dir, 'keys', `${service}.pem`)));
}

function mint(opts: { signWith: string; kid: string; iss: string }): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: opts.kid }));
  const payload = b64url(
    JSON.stringify({
      iss: opts.iss,
      aud: ENTRY.service,
      tenant: 'tenant-a',
      cap: ENTRY.capability,
      exp: nowSeconds() + 60,
    })
  );
  const sig = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKeyOf(opts.signWith));
  return `${header}.${payload}.${sig.toString('base64url')}`;
}

const target = () => ({ service: ENTRY.service, method: ENTRY.method, path: ENTRY.path });

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'accepted';
  } catch (error) {
    return error instanceof MeshCapabilityError ? error.code : `other:${String(error)}`;
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mesh-keys-'));
  execFileSync('bash', [SCRIPT, '--out', dir, '--issuers', `${FINANCE} ${REPORTING} document-service`], {
    stdio: 'pipe',
  });
  const jwks = readFileSync(join(dir, 'jwks.json'));
  server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(jwks);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  previousUrl = process.env.MESH_JWKS_URL;
  process.env.MESH_JWKS_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks.json`;
});

afterAll(async () => {
  if (previousUrl === undefined) delete process.env.MESH_JWKS_URL;
  else process.env.MESH_JWKS_URL = previousUrl;
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

describe('generated mesh keys against the D1 verifier', () => {
  it('verifies a token signed with a generated key, through the real keyset resolver', async () => {
    const principal = await verifyMeshCapabilityToken(
      mint({ signWith: FINANCE, kid: FINANCE, iss: FINANCE }),
      target()
    );
    expect(principal).toMatchObject({ issuer: FINANCE, tenant: 'tenant-a', capability: ENTRY.capability });
  });

  it('refuses a token signed by one service that claims another service as issuer', async () => {
    // reporting-service signs with its own key and its own kid, but says it is finance-service.
    const claimsOther = mint({ signWith: REPORTING, kid: REPORTING, iss: FINANCE });
    expect(await code(verifyMeshCapabilityToken(claimsOther, target()))).toBe('MESH_KEY_ISSUER_MISMATCH');
    // It borrows finance-service's kid instead: the signature no longer matches that key.
    const borrowsKid = mint({ signWith: REPORTING, kid: FINANCE, iss: FINANCE });
    expect(await code(verifyMeshCapabilityToken(borrowsKid, target()))).toBe('MESH_SIGNATURE_INVALID');
  });

  it('publishes only public keys, one per issuer, with the service name as key id', () => {
    const doc = JSON.parse(readFileSync(join(dir, 'jwks.json'), 'utf8')) as { keys: Array<Record<string, string>> };
    expect(doc.keys.map((k) => k.kid).sort()).toEqual(['document-service', FINANCE, REPORTING]);
    for (const key of doc.keys) {
      expect(key).not.toHaveProperty('d');
      expect(key.alg).toBe('RS256');
      expect(key.e).toBe('AQAB');
    }
  });

  it('writes each private key as a file readable by its owner only', () => {
    for (const s of [FINANCE, REPORTING, 'document-service']) {
      expect(statSync(join(dir, 'keys', `${s}.pem`)).mode & 0o777).toBe(0o600);
    }
  });

  it('is additive: a second run keeps existing keys and adds only the new issuer', () => {
    const before = readFileSync(join(dir, 'keys', `${FINANCE}.pem`));
    execFileSync('bash', [SCRIPT, '--out', dir, '--issuers', `${FINANCE} search-service`], { stdio: 'pipe' });
    expect(readFileSync(join(dir, 'keys', `${FINANCE}.pem`)).equals(before)).toBe(true);
    const doc = JSON.parse(readFileSync(join(dir, 'jwks.json'), 'utf8')) as { keys: Array<{ kid: string }> };
    expect(doc.keys.map((k) => k.kid)).toContain('search-service');
    expect(doc.keys).toHaveLength(4);
  });

  it('refuses to write private keys inside the repository', () => {
    expect(() =>
      execFileSync('bash', [SCRIPT, '--out', join(REPO, 'tmp-mesh'), '--issuers', FINANCE], { stdio: 'pipe' })
    ).toThrow();
  });
});

describe('issuer set derived from the tree', () => {
  const derived = execFileSync('bash', [ISSUERS_SCRIPT, REPO], { encoding: 'utf8' }).split('\n').filter(Boolean);

  it('covers every issuer the policy table already names', () => {
    for (const issuer of new Set(MESH_CAPABILITY_POLICY.flatMap((e) => [...e.issuers]))) {
      expect(derived).toContain(issuer);
    }
  });

  it('is a set of names the generator accepts as file names and key ids', () => {
    expect(derived.length).toBeGreaterThan(0);
    for (const name of derived) expect(name).toMatch(/^[a-z0-9][a-z0-9-]*$/);
  });
});
