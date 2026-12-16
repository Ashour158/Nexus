import { verify as cryptoVerify } from 'node:crypto';
import { Counter } from 'prom-client';
import { resolveJwksPublicKey } from './verify-token.js';
import {
  resolveMeshCapability,
  type MeshCapabilityEntry,
} from './mesh-capability-policy.js';

/**
 * Tenant-scoped capability tokens for the internal mesh.
 *
 * THE DEFECT THIS REPLACES
 * Every internal call today carries one shared secret (`x-service-token`) and a
 * `x-tenant-id` header the callee believes. The secret is caller-blind and
 * tenant-blind: any of the eighteen services holding it can act for any tenant,
 * and the callee cannot tell which service asked. A tenant-scoped capability
 * token fixes both halves, because the tenant and the capability are inside the
 * signature and the issuer is named in it.
 *
 * WHAT A CALLEE CHECKS, IN ORDER
 *   1. Shape and algorithm: three segments, RS256. Anything else is refused.
 *   2. The key id belongs to the claimed issuer (`kid` is the issuer name, or
 *      `<issuer>:<anything>` for a rotation), then the signature against that
 *      key, resolved by `kid` from the mesh keyset. No keyset configured is a
 *      refusal, never a fallback.
 *   3. `aud` is this service, and `exp`/`nbf` hold within a 5 second skew.
 *   4. The route resolves in `mesh-capability-policy.ts`, the token's `cap`
 *      matches that entry, and the token's `iss` is listed as an allowed issuer
 *      for it. A route with no entry accepts nothing.
 *
 * WHY THE TOKEN IS NOT THE WHOLE BOUNDARY
 * The caller mints its own token, so a compromised caller can put any capability
 * name in it. The policy table is what says a name is one this issuer was
 * allowed to ask for; the signature is what makes the issuer trustworthy. Both
 * are needed and neither is sufficient.
 *
 * FAIL CLOSED
 * An unset or unparseable `MESH_JWKS_URL`, a missing `kid`, an unreachable
 * keyset, and an unmapped route all refuse. There is no path here that falls
 * back to the shared secret: a request that presents a capability token is
 * decided by that token alone, and a broken key configuration looks like a
 * closed door rather than an open one.
 */

/** Header carrying the capability token. Distinct from `x-service-token` on purpose. */
export const MESH_CAPABILITY_HEADER = 'x-mesh-capability';

/** Algorithm a capability token must use. Symmetric algorithms are refused: see the header note. */
const MESH_CAPABILITY_ALG = 'RS256';

/**
 * Whether a key id belongs to an issuer. A keyset holds one key per issuing
 * service, named by the service: `finance-service`, or `finance-service:2` while
 * a rotation has two keys live. Without this check any key in the keyset would
 * verify a token claiming any issuer, and separate keys would buy nothing: a
 * compromised service could mint as every other one.
 */
export function meshKidBelongsToIssuer(kid: string, issuer: string): boolean {
  return issuer.length > 0 && (kid === issuer || kid.startsWith(`${issuer}:`));
}

/** Tolerated clock difference between the minting service and the callee. */
const CLOCK_SKEW_SECONDS = 5;

export type MeshCapabilityErrorCode =
  | 'MESH_KEY_UNCONFIGURED'
  | 'MESH_TOKEN_MALFORMED'
  | 'MESH_SIGNATURE_INVALID'
  | 'MESH_KEY_ISSUER_MISMATCH'
  | 'MESH_AUDIENCE_MISMATCH'
  | 'MESH_TOKEN_EXPIRED'
  | 'MESH_ROUTE_UNMAPPED'
  | 'MESH_CAPABILITY_NOT_PERMITTED';

/** A refusal, with a code the callee returns and the counter records. */
export class MeshCapabilityError extends Error {
  readonly code: MeshCapabilityErrorCode;

  constructor(code: MeshCapabilityErrorCode, message: string) {
    super(message);
    this.name = 'MeshCapabilityError';
    this.code = code;
  }
}

/** The verified identity of an internal caller. */
export interface MeshPrincipal {
  /** Calling service, from the signed `iss`. */
  issuer: string;
  /** Tenant the call may act for, from the signed `tenant`. */
  tenant: string;
  /** Capability the token was minted for. */
  capability: string;
  /** End user the call acts for, when there is one. */
  subject?: string;
  /** Token id, for audit and replay investigation. */
  jti?: string;
}

export interface MeshVerifyOptions {
  /** Service the request arrived at; the token's `aud` must name it. */
  service: string;
  /** Request method, used to resolve the policy entry. */
  method: string;
  /** Registered route pattern or request path, used to resolve the policy entry. */
  path: string;
  /** Test seam. Defaults to the mesh keyset resolver. */
  resolveKey?: (token: string) => Promise<string>;
  /** Test seam. Defaults to the wall clock. */
  nowSeconds?: () => number;
}

interface MeshTokenClaims {
  iss?: unknown;
  aud?: unknown;
  tenant?: unknown;
  cap?: unknown;
  sub?: unknown;
  jti?: unknown;
  exp?: unknown;
  nbf?: unknown;
}

function decodeSegment<T>(segment: string): T {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as T;
}

/** The configured mesh keyset URL or file path, or empty when unset. */
export function meshKeysetUrl(): string {
  return (process.env.MESH_JWKS_URL ?? '').trim();
}

/** Local mounted JWKS file path (preferred over HTTP hop inside single-host/VPC stacks). */
export function meshKeysetFile(): string {
  return (process.env.MESH_JWKS_FILE ?? '').trim();
}

/**
 * Resolve the issuer's public key. Checks a mounted local `MESH_JWKS_FILE` (or
 * `file://` `MESH_JWKS_URL`) first, then falls back to HTTP `MESH_JWKS_URL`.
 * An unconfigured keyset refuses here before any network call.
 */
async function defaultResolveKey(token: string): Promise<string> {
  const localFile = meshKeysetFile();
  if (localFile) {
    const { resolveLocalJwksPublicKey } = await import('./mesh-minter.js');
    return resolveLocalJwksPublicKey(localFile, token);
  }
  const url = meshKeysetUrl();
  if (!url) {
    throw new MeshCapabilityError(
      'MESH_KEY_UNCONFIGURED',
      'MESH_JWKS_FILE / MESH_JWKS_URL is not set. A capability token cannot be verified without the mesh keyset, and the shared service token is not accepted in its place.'
    );
  }
  if (url.startsWith('file://')) {
    const { resolveLocalJwksPublicKey } = await import('./mesh-minter.js');
    return resolveLocalJwksPublicKey(url, token);
  }
  try {
    return await resolveJwksPublicKey(url, token);
  } catch (error) {
    throw new MeshCapabilityError(
      'MESH_KEY_UNCONFIGURED',
      `Mesh keyset unusable: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function audienceMatches(aud: unknown, service: string): boolean {
  if (typeof aud === 'string') return aud === service;
  if (Array.isArray(aud)) return aud.some((entry) => entry === service);
  return false;
}

/**
 * Verify a capability token for a specific route at a specific service.
 *
 * Resolves with the caller's identity or throws `MeshCapabilityError`. It never
 * returns a partial principal: a caller that cannot be placed in the policy
 * table gets nothing.
 */
export async function verifyMeshCapabilityToken(
  token: string,
  options: MeshVerifyOptions
): Promise<MeshPrincipal> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new MeshCapabilityError('MESH_TOKEN_MALFORMED', 'Capability token is not a three-part JWT');
  }
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];

  let header: { alg?: unknown; kid?: unknown };
  let claims: MeshTokenClaims;
  try {
    header = decodeSegment<{ alg?: unknown; kid?: unknown }>(headerB64);
    claims = decodeSegment<MeshTokenClaims>(payloadB64);
  } catch {
    throw new MeshCapabilityError('MESH_TOKEN_MALFORMED', 'Capability token header or payload is not JSON');
  }

  if (header.alg !== MESH_CAPABILITY_ALG) {
    throw new MeshCapabilityError(
      'MESH_SIGNATURE_INVALID',
      `Capability token algorithm is ${String(header.alg)}; only ${MESH_CAPABILITY_ALG} is accepted`
    );
  }
  if (typeof header.kid !== 'string' || header.kid.length === 0) {
    throw new MeshCapabilityError('MESH_SIGNATURE_INVALID', 'Capability token carries no key id');
  }

  if (typeof claims.iss === 'string' && claims.iss.length > 0 && !meshKidBelongsToIssuer(header.kid, claims.iss)) {
    throw new MeshCapabilityError(
      'MESH_KEY_ISSUER_MISMATCH',
      `Capability token claims issuer ${claims.iss} but is signed under key ${header.kid}`
    );
  }

  const resolveKey = options.resolveKey ?? defaultResolveKey;
  const pem = await resolveKey(token);
  const signingInput = `${headerB64}.${payloadB64}`;
  let signatureOk = false;
  try {
    signatureOk = cryptoVerify(
      'RSA-SHA256',
      Buffer.from(signingInput),
      pem,
      Buffer.from(signatureB64, 'base64url')
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    throw new MeshCapabilityError('MESH_SIGNATURE_INVALID', 'Capability token signature does not verify');
  }

  const now = options.nowSeconds ? options.nowSeconds() : Math.floor(Date.now() / 1000);
  if (!audienceMatches(claims.aud, options.service)) {
    throw new MeshCapabilityError(
      'MESH_AUDIENCE_MISMATCH',
      `Capability token is for ${JSON.stringify(claims.aud)}, not ${options.service}`
    );
  }
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS < now) {
    throw new MeshCapabilityError('MESH_TOKEN_EXPIRED', 'Capability token is expired or has no expiry');
  }
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_SECONDS > now) {
    throw new MeshCapabilityError('MESH_TOKEN_EXPIRED', 'Capability token is not valid yet');
  }
  if (typeof claims.iss !== 'string' || claims.iss.length === 0) {
    throw new MeshCapabilityError('MESH_TOKEN_MALFORMED', 'Capability token names no issuer');
  }
  if (typeof claims.tenant !== 'string' || claims.tenant.length === 0) {
    throw new MeshCapabilityError('MESH_TOKEN_MALFORMED', 'Capability token names no tenant');
  }
  if (typeof claims.cap !== 'string' || claims.cap.length === 0) {
    throw new MeshCapabilityError('MESH_TOKEN_MALFORMED', 'Capability token names no capability');
  }

  const entry: MeshCapabilityEntry | undefined = resolveMeshCapability({
    service: options.service,
    method: options.method,
    path: options.path,
  });
  if (!entry) {
    throw new MeshCapabilityError(
      'MESH_ROUTE_UNMAPPED',
      `No capability policy entry for ${options.method} ${options.path} at ${options.service}`
    );
  }
  if (entry.capability !== claims.cap) {
    throw new MeshCapabilityError(
      'MESH_CAPABILITY_NOT_PERMITTED',
      `Capability ${claims.cap} is not the capability for ${options.method} ${entry.path}`
    );
  }
  if (!entry.issuers.includes(claims.iss)) {
    throw new MeshCapabilityError(
      'MESH_CAPABILITY_NOT_PERMITTED',
      `${claims.iss} is not listed as an issuer of ${entry.capability}`
    );
  }

  return {
    issuer: claims.iss,
    tenant: claims.tenant,
    capability: claims.cap,
    ...(typeof claims.sub === 'string' && claims.sub.length > 0 ? { subject: claims.sub } : {}),
    ...(typeof claims.jti === 'string' && claims.jti.length > 0 ? { jti: claims.jti } : {}),
  };
}

/**
 * Which credential decided each internal request.
 *
 * This counter is the whole proof of the first migration deploy: every internal
 * request lands in exactly one branch, `legacy` is the work still to move, and
 * it is the number that has to reach zero before a route can be made strict.
 * A refusal is counted too, with the code, so a broken key or a policy gap shows
 * up as a rising `refused` line rather than as silence.
 */
export const meshInternalAuthTotal = new Counter({
  name: 'nexus_mesh_internal_auth_total',
  help: 'Internal service-to-service requests by the credential branch that decided them',
  labelNames: ['service', 'route', 'branch', 'reason'],
});

export type MeshAuthBranch = 'capability' | 'legacy' | 'refused';

/** Record one internal request. `route` is a registered pattern, never a raw path. */
export function recordMeshInternalAuth(input: {
  service: string;
  route: string;
  branch: MeshAuthBranch;
  reason?: string;
}): void {
  meshInternalAuthTotal.inc({
    service: input.service,
    route: input.route,
    branch: input.branch,
    reason: input.reason ?? '',
  });
}
