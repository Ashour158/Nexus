import { timingSafeEqual } from 'node:crypto';

/**
 * The one place `INTERNAL_SERVICE_TOKEN` is compared.
 *
 * Why this exists: eighteen services each wrote their own copy of this check, and one of
 * them (auth-service) failed open when the variable was unset. A security-critical
 * comparison that lives in eighteen places has eighteen chances to be wrong, no single
 * place to add a previous-token slot, and no way to audit what is being compared.
 * Measured on main at the time of writing: 191 non-test occurrences of the variable, 78
 * read sites across 69 files, 18 local helpers. (An earlier report said 176 comparisons;
 * that figure was wrong and came from a summary rather than the tree.)
 *
 * THE CONTRACT
 *   - `INTERNAL_SERVICE_TOKEN` is the current value. `INTERNAL_SERVICE_TOKEN_PREVIOUS`
 *     is optional and exists only so a rotation can run as two deploys instead of a flag
 *     day: deploy A sets PREVIOUS to the old value everywhere, both are accepted; deploy
 *     B clears it. A dual-accept window that has never had both branches run is not a
 *     rotation story, so the test file exercises each branch.
 *   - An unset or empty current token REFUSES every request. Fail closed, always: an
 *     unset secret must look like a closed door, not an open one. auth-service's helper
 *     used to `return true` here; that branch is gone and its removal is deliberate.
 *   - Comparison is timing-safe. The plain `===` this replaces leaked length and prefix
 *     timing for a 48-byte random token; it was not a launch blocker, but the fix belongs
 *     in the one place the comparison now lives.
 */

/** Header every internal call carries. Defined once so a typo cannot invent a second one. */
export const INTERNAL_SERVICE_TOKEN_HEADER = 'x-service-token';

function read(name: string): string {
  return (process.env[name] ?? '').trim();
}

/**
 * The tokens a request may present, current first. Empty entries are dropped, so an
 * unset previous token cannot become an empty-string token that matches a missing header.
 */
export function internalServiceTokenCandidates(): string[] {
  return [read('INTERNAL_SERVICE_TOKEN'), read('INTERNAL_SERVICE_TOKEN_PREVIOUS')].filter(
    (t) => t.length > 0
  );
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  // Length is compared first because timingSafeEqual throws on a length mismatch. The
  // length of a fixed-size random token is not a secret worth hiding here.
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Verify an incoming `x-service-token` header value.
 *
 * Fails closed: no configured token, or no header, means false. A non-string header
 * (Fastify can give an array when a header repeats) is a refusal, not a coercion.
 */
export function verifyInternalServiceToken(headerValue: unknown): boolean {
  if (typeof headerValue !== 'string' || headerValue.length === 0) return false;
  const candidates = internalServiceTokenCandidates();
  if (candidates.length === 0) return false;
  let ok = false;
  // Every candidate is compared, without early exit, so the number of accepted tokens is
  // not visible in the timing either.
  for (const candidate of candidates) {
    if (timingSafeEqualStr(headerValue, candidate)) ok = true;
  }
  return ok;
}

/**
 * The token an outbound internal call must send: the current one, never the previous.
 * Throws rather than sending an empty header, because a call without a token is a 401
 * from a service that is working correctly.
 */
export function currentInternalServiceToken(): string {
  const token = read('INTERNAL_SERVICE_TOKEN');
  if (!token) {
    throw new Error(
      'INTERNAL_SERVICE_TOKEN is not set. Every service in the mesh must be configured with the same value; without it service-to-service calls cannot be authenticated.'
    );
  }
  return token;
}
