import {
  type JsonWebKey as CryptoJsonWebKey,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MeshCapabilityError, meshKidBelongsToIssuer } from './mesh-capability.js';

/**
 * Mesh D2 RS256 capability token minter and local JWKS keyset loader.
 *
 * Completes the minting half of `mesh-capability.ts`:
 *   - Each service mounts its own RSA private key (`MESH_PRIVATE_KEY_PATH` or
 *     `MESH_PRIVATE_KEY_PEM`) and signs short-lived RS256 capability JWTs whose
 *     `kid` belongs to its own `iss` (`<service>` or `<service>:<rotation>`).
 *   - Callees can verify against either a remote `MESH_JWKS_URL` or a mounted
 *     read-only `MESH_JWKS_FILE` / `file://` keyset with zero runtime network hop.
 */

export const DEFAULT_MESH_TOKEN_TTL_SECONDS = 60;
const MIN_MESH_TOKEN_TTL_SECONDS = 5;
const MAX_MESH_TOKEN_TTL_SECONDS = 300;

export interface MeshMintOptions {
  /** Issuing service name (`iss`), e.g. 'planning-service'. */
  issuer: string;
  /** Target service name (`aud`), e.g. 'analytics-service'. */
  audience: string;
  /** Tenant scope (`tenant`) embedded in the signed payload. */
  tenantId: string;
  /** Capability name from `MESH_CAPABILITY_POLICY`. */
  capability: string;
  /** Optional end-user subject (`sub`). */
  subject?: string;
  /** Key id (`kid`); defaults to `process.env.MESH_KEY_ID` or `issuer`. */
  kid?: string;
  /** Explicit PEM private key; defaults to env `MESH_PRIVATE_KEY_PEM` or `MESH_PRIVATE_KEY_PATH`. */
  privateKeyPem?: string;
  /** Token lifetime in seconds (clamped 5..300, default 60). */
  ttlSeconds?: number;
  /** Test seam for deterministic timestamps. */
  nowSeconds?: () => number;
}

interface JwkKey {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
}

interface JwksDocument {
  keys?: JwkKey[];
}

const privateKeyCache = new Map<string, string>();
const localJwksCache = new Map<string, { loadedAt: number; keys: Map<string, string> }>();
const LOCAL_JWKS_CACHE_MS = 30_000;

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Load the caller's RSA private key PEM from explicit input, env PEM, or mounted file path. */
export function loadMeshPrivateKeyPem(explicitPem?: string): string {
  if (explicitPem && explicitPem.trim().length > 0) return explicitPem.trim();

  const envPem = (process.env.MESH_PRIVATE_KEY_PEM ?? '').trim();
  if (envPem.length > 0) return envPem.replace(/\\n/g, '\n');

  const keyPath = (process.env.MESH_PRIVATE_KEY_PATH ?? '').trim();
  if (!keyPath) {
    throw new MeshCapabilityError(
      'MESH_KEY_UNCONFIGURED',
      'No mesh private key configured. Set MESH_PRIVATE_KEY_PATH or MESH_PRIVATE_KEY_PEM.'
    );
  }

  const cached = privateKeyCache.get(keyPath);
  if (cached) return cached;

  try {
    const pem = readFileSync(keyPath, 'utf8').trim();
    if (!pem) {
      throw new Error(`mesh private key file ${keyPath} is empty`);
    }
    privateKeyCache.set(keyPath, pem);
    return pem;
  } catch (err) {
    throw new MeshCapabilityError(
      'MESH_KEY_UNCONFIGURED',
      `Unable to read mesh private key at ${keyPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Mint one RS256 Mesh D2 capability JWT.
 *
 * Refuses to mint if `kid` does not belong to `issuer`, if required claims are empty,
 * or if no private key is configured.
 */
export function mintMeshCapabilityToken(options: MeshMintOptions): string {
  const issuer = options.issuer.trim();
  const audience = options.audience.trim();
  const tenantId = options.tenantId.trim();
  const capability = options.capability.trim();
  const kid = (options.kid ?? process.env.MESH_KEY_ID ?? issuer).trim();

  if (!issuer || !audience || !tenantId || !capability) {
    throw new MeshCapabilityError(
      'MESH_TOKEN_MALFORMED',
      'mintMeshCapabilityToken requires non-empty issuer, audience, tenantId, and capability'
    );
  }
  if (!meshKidBelongsToIssuer(kid, issuer)) {
    throw new MeshCapabilityError(
      'MESH_KEY_ISSUER_MISMATCH',
      `Refusing to mint mesh token: kid "${kid}" does not belong to issuer "${issuer}"`
    );
  }

  const privateKeyPem = loadMeshPrivateKeyPem(options.privateKeyPem);
  const now = options.nowSeconds ? options.nowSeconds() : Math.floor(Date.now() / 1000);
  const requestedTtl = options.ttlSeconds ?? DEFAULT_MESH_TOKEN_TTL_SECONDS;
  const ttl = Math.min(MAX_MESH_TOKEN_TTL_SECONDS, Math.max(MIN_MESH_TOKEN_TTL_SECONDS, Math.floor(requestedTtl)));

  const header = { alg: 'RS256', typ: 'JWT', kid };
  const payload: Record<string, unknown> = {
    iss: issuer,
    aud: audience,
    tenant: tenantId,
    cap: capability,
    jti: randomUUID(),
    iat: now,
    nbf: now,
    exp: now + ttl,
  };
  if (options.subject && options.subject.trim().length > 0) {
    payload.sub = options.subject.trim();
  }

  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  const signature = cryptoSign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKeyPem);
  return `${signingInput}.${signature.toString('base64url')}`;
}

export interface CachedMeshMinterOptions {
  issuer: string;
  kid?: string;
  privateKeyPem?: string;
  ttlSeconds?: number;
  nowSeconds?: () => number;
}

/**
 * Create a service-scoped minter with an in-memory cache (reusing tokens for half
 * their TTL so hot mesh paths do not pay RSA signing on every request).
 */
export function createMeshTokenMinter(base: CachedMeshMinterOptions) {
  const cache = new Map<string, { token: string; refreshAt: number }>();

  return {
    mint(params: { audience: string; tenantId: string; capability: string; subject?: string }): string {
      const now = base.nowSeconds ? base.nowSeconds() : Math.floor(Date.now() / 1000);
      const key = `${params.audience}|${params.tenantId}|${params.capability}|${params.subject ?? ''}`;
      const hit = cache.get(key);
      if (hit && now < hit.refreshAt) return hit.token;

      const ttl = base.ttlSeconds ?? DEFAULT_MESH_TOKEN_TTL_SECONDS;
      const token = mintMeshCapabilityToken({
        issuer: base.issuer,
        kid: base.kid,
        privateKeyPem: base.privateKeyPem,
        ttlSeconds: ttl,
        nowSeconds: base.nowSeconds,
        ...params,
      });
      const clampedTtl = Math.min(MAX_MESH_TOKEN_TTL_SECONDS, Math.max(MIN_MESH_TOKEN_TTL_SECONDS, Math.floor(ttl)));
      cache.set(key, { token, refreshAt: now + Math.max(1, Math.floor(clampedTtl / 2)) });
      return token;
    },
    clear(): void {
      cache.clear();
    },
  };
}

/**
 * Resolve an RSA public key PEM from a local mounted JWKS JSON file (`mesh-jwks.json`).
 * Supports plain filesystem paths and `file://` URLs.
 */
export function resolveLocalJwksPublicKey(filePathOrUrl: string, token: string): string {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new MeshCapabilityError('MESH_TOKEN_MALFORMED', 'Capability token is not a three-part JWT');
  }
  let kid: string | undefined;
  try {
    const header = JSON.parse(Buffer.from(parts[0] as string, 'base64url').toString('utf8')) as { kid?: unknown };
    kid = typeof header.kid === 'string' ? header.kid : undefined;
  } catch {
    throw new MeshCapabilityError('MESH_TOKEN_MALFORMED', 'Capability token header is not JSON');
  }
  if (!kid) {
    throw new MeshCapabilityError('MESH_SIGNATURE_INVALID', 'Capability token carries no key id');
  }

  const filePath = filePathOrUrl.startsWith('file://') ? fileURLToPath(filePathOrUrl) : filePathOrUrl;
  const nowMs = Date.now();
  let entry = localJwksCache.get(filePath);
  if (!entry || nowMs - entry.loadedAt > LOCAL_JWKS_CACHE_MS || !entry.keys.has(kid)) {
    let parsed: JwksDocument;
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8')) as JwksDocument;
    } catch (err) {
      throw new MeshCapabilityError(
        'MESH_KEY_UNCONFIGURED',
        `Unable to read local mesh JWKS at ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const keys = new Map<string, string>();
    for (const jwk of parsed.keys ?? []) {
      if (!jwk.kid || jwk.kty !== 'RSA') continue;
      const pem = createPublicKey({ key: jwk as CryptoJsonWebKey, format: 'jwk' }).export({
        type: 'spki',
        format: 'pem',
      }) as string;
      keys.set(jwk.kid, pem);
    }
    entry = { loadedAt: nowMs, keys };
    localJwksCache.set(filePath, entry);
  }

  const pem = entry.keys.get(kid);
  if (!pem) {
    throw new MeshCapabilityError('MESH_SIGNATURE_INVALID', `Unknown mesh key id "${kid}" in local JWKS`);
  }
  return pem;
}

/** Clear cached private keys and local JWKS snapshots (for tests and hot rotation). */
export function clearMeshMinterCaches(): void {
  privateKeyCache.clear();
  localJwksCache.clear();
}
