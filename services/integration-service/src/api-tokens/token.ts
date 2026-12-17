import { PUBLIC_SCOPES } from './scopes.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Scoped API tokens for external systems.
 *
 * An ERP or a customer's data warehouse needs to read and write quotes and
 * invoices. Giving it a user session would be wrong three ways: the token would
 * carry a person's full permissions, it would expire with their session, and
 * every write would be attributed to a human who did not do it.
 *
 * So: a token is its own principal. It is bound to one tenant, carries an
 * explicit list of scopes, can expire, can be revoked, and is stored only as a
 * SHA-256 hash — the plaintext is shown once at creation and never again.
 *
 * This module is pure: minting, hashing, scope matching and the validity check.
 * Storage and transport live in `store.ts` and `plugin.ts`.
 */

/** Recognisable prefix so a leaked token is greppable in logs and secret scanners. */
export const TOKEN_PREFIX = 'nx_live_';
const SECRET_BYTES = 32;
/** Enough of the hash to look a token up without keeping a plaintext index. */
const LOOKUP_PREFIX_LENGTH = 12;

export interface ApiTokenRecord {
  id: string;
  tenantId: string;
  name: string;
  scopes: string[];
  /** First characters of the token hash, indexed for lookup. */
  tokenPrefix: string;
  expiresAt?: Date | null;
  revokedAt?: Date | null;
  lastUsedAt?: Date | null;
  /** Set when this token was replaced by a rotation; the new token carries the id. */
  rotatedAt?: Date | null;
  /** The token this one replaced, when it was created by a rotation. */
  rotatedFrom?: string | null;
  createdBy?: string | null;
}

export interface MintedToken {
  /** Full token — returned to the caller exactly once. */
  token: string;
  tokenPrefix: string;
  tokenHash: string;
}

/** SHA-256 of the full token; what the database stores. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Lookup key derived from the hash (never from the secret itself). */
export function tokenLookupPrefix(tokenHash: string): string {
  return tokenHash.slice(0, LOOKUP_PREFIX_LENGTH);
}

export function mintToken(): MintedToken {
  const token = TOKEN_PREFIX + randomBytes(SECRET_BYTES).toString('base64url');
  const tokenHash = hashToken(token);
  return { token, tokenPrefix: tokenLookupPrefix(tokenHash), tokenHash };
}

/** Constant-time hash comparison — a token check must not leak by timing. */
export function hashesMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function looksLikeApiToken(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.startsWith(TOKEN_PREFIX) && value.length > TOKEN_PREFIX.length + 16;
}

/**
 * Scope matching. `quotes:read` is required by a route; a token may hold
 * `quotes:read`, `quotes:*` or `*`. A token with `quotes:write` does **not**
 * imply `quotes:read` — read and write are separate grants, so a write-only
 * integration cannot scrape data.
 */
export function hasScope(granted: string[], required: string): boolean {
  if (granted.includes('*')) return true;
  if (granted.includes(required)) return true;
  const [resource] = required.split(':');
  return granted.includes(resource + ':*');
}

export function missingScopes(granted: string[], required: string[]): string[] {
  return required.filter((scope) => !hasScope(granted, scope));
}

export type TokenRejection =
  | 'UNKNOWN_TOKEN'
  | 'REVOKED'
  | 'EXPIRED'
  | 'TENANT_MISMATCH'
  | 'INSUFFICIENT_SCOPE';

export interface TokenCheck {
  ok: boolean;
  rejection?: TokenRejection;
  message?: string;
}

export interface TokenCheckInput {
  record: ApiTokenRecord | null;
  /** The token the caller presented. */
  presentedToken: string;
  /** The stored hash, when the store hands it over for a constant-time compare. */
  storedHash?: string;
  requiredScopes?: string[];
  /** When the route is tenant-scoped, the tenant the token must belong to. */
  tenantId?: string;
  now?: Date;
}

/**
 * Validate a presented token against its stored record.
 *
 * Order: unknown → revoked → expired → tenant → scope. Revocation and expiry are
 * checked before scopes so a revoked token reports the real reason instead of a
 * misleading permission error.
 */
export function checkToken(input: TokenCheckInput): TokenCheck {
  const now = input.now ?? new Date();
  const record = input.record;
  if (!record) {
    return { ok: false, rejection: 'UNKNOWN_TOKEN', message: 'Unknown API token' };
  }
  if (input.storedHash && !hashesMatch(hashToken(input.presentedToken), input.storedHash)) {
    return { ok: false, rejection: 'UNKNOWN_TOKEN', message: 'Unknown API token' };
  }
  if (record.revokedAt) {
    return { ok: false, rejection: 'REVOKED', message: 'This API token has been revoked' };
  }
  if (record.expiresAt && record.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, rejection: 'EXPIRED', message: 'This API token has expired' };
  }
  if (input.tenantId && record.tenantId !== input.tenantId) {
    return { ok: false, rejection: 'TENANT_MISMATCH', message: 'Token belongs to another tenant' };
  }
  const required = input.requiredScopes ?? [];
  const missing = missingScopes(record.scopes, required);
  if (missing.length > 0) {
    return {
      ok: false,
      rejection: 'INSUFFICIENT_SCOPE',
      message: 'Token is missing scope: ' + missing.join(', '),
    };
  }
  return { ok: true };
}

/** Scope catalogue — the only scopes a token may be created with. */
export const API_SCOPES = [
  'quotes:read',
  'quotes:write',
  'invoices:read',
  'invoices:write',
  'products:read',
  ...PUBLIC_SCOPES,
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export function validateScopes(scopes: string[]): string[] {
  const problems: string[] = [];
  if (scopes.length === 0) problems.push('At least one scope is required');
  for (const scope of scopes) {
    if (scope === '*') {
      problems.push('Wildcard scope * is not allowed; grant scopes explicitly');
      continue;
    }
    if (!API_SCOPES.includes(scope as ApiScope) && !/^[a-z]+:\*$/.test(scope)) {
      problems.push('Unknown scope: ' + scope);
    }
  }
  return problems;
}
