import { GraphQLError } from 'graphql';
import { verifyBearerToken } from './verify-token.js';

/**
 * The one place a GraphQL request's principal and tenant come from.
 *
 * The bug this exists to end: a GraphQL context that took the tenant from the caller's own
 * `x-tenant-id` header, or from the body of an unverified token, let any authenticated caller name
 * another tenant and read its rows. A route guard that only checks "a principal exists" does not
 * close that, because the caller's token is genuine - it just belongs to somebody else. So the
 * guard verifies the token, and the tenant it returns is the only tenant a resolver can filter on.
 *
 * Two calls, both from the route handler before yoga runs:
 *   const principal = requireGraphQLPrincipal(req);   // throws UNAUTHENTICATED when there is no
 *                                                     // valid bearer token
 *   applyVerifiedTenantHeader(req, principal.tenantId);
 *
 * and one from the context factory:
 *   const tenantId = requireVerifiedTenant(request);  // throws when the header was not set by the
 *                                                     // handler, so a caller that sends its own
 *                                                     // is refused rather than obeyed
 *
 * The header is a server-to-server carrier, not a trust boundary: the handler overwrites whatever
 * the caller sent, and deletes it when there is no verified tenant, so the value the context reads
 * is always one this process put there.
 */

export const VERIFIED_TENANT_HEADER = 'x-nexus-verified-tenant';

/**
 * The user id, carried the same way and for the same reason.
 *
 * Every context used to get the user id by base64-decoding the middle segment of the bearer token
 * and reading `sub` - no signature check, no expiry, no issuer. That is not a weaker identity than
 * a verified one; it is an identity the caller writes. The guard verifies the token and this header
 * carries the result, so `sub` can only come from a token whose signature checked out.
 */
export const VERIFIED_USER_HEADER = 'x-nexus-verified-user';

export interface GraphQLPrincipal {
  userId: string;
  tenantId: string;
}

/** Refused rather than anonymous: a GraphQL operation with no principal is not a read of nothing. */
function unauthenticated(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: 'UNAUTHENTICATED', status: 401 } });
}

/**
 * A request the helpers below can read a header from: either a Fetch-shaped request, whose
 * `headers` is a `Headers` with `.get`, or a Fastify request, whose `headers` is a plain
 * `IncomingHttpHeaders` map. Structural on purpose, so no service has to import Fastify's or
 * undici's types to call a shared helper.
 */
export type HeaderSource =
  | { headers: { get: (name: string) => string | null } }
  | { headers: Record<string, string | string[] | undefined> };

/**
 * One header by name, from either shape.
 *
 * The contract is a case-insensitive lookup, because HTTP header field names are case-insensitive
 * by spec: a helper that only answers when the producer happened to lowercase the name is the
 * buggy version, not the simple one. `Headers.get` already honours that. Fastify's map is keyed by
 * the lowercased name, so lowercasing the name first is the fast path for it - an optimisation
 * inside the contract, not the contract itself. The scan behind it is what makes the lookup
 * case-insensitive for a map that was not normalised (a test, a proxy, a hand-built object), and
 * deleting it as redundant is how `Authorization` stops reading on one shape and not the other.
 */
export function headerOf(source: HeaderSource, name: string): string | null {
  const headers = source?.headers as unknown;
  if (!headers || typeof headers !== 'object') return null;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === 'function') {
    return (getter as (n: string) => string | null).call(headers, name);
  }
  const map = headers as Record<string, string | string[] | undefined>;
  const lower = name.toLowerCase();
  // Fastify's map is keyed by the lowercased name, so the direct lookup is the normal path. The
  // scan is the fallback for a map built by hand (a test, or a proxy that did not normalise),
  // because a header that is present must not read as absent.
  let value = map[lower] ?? map[name];
  if (value === undefined) {
    for (const key of Object.keys(map)) {
      if (key.toLowerCase() === lower) {
        value = map[key];
        break;
      }
    }
  }
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/**
 * The verified principal for this request, or a refusal.
 *
 * Verification is `verifyBearerToken` (RS256 via AUTH_JWKS_URL, else HS256 via JWT_SECRET), the
 * same call the REST bootstrap makes, so a token this accepts is one the REST routes would accept.
 */
export async function requireGraphQLPrincipal(request: HeaderSource): Promise<GraphQLPrincipal> {
  const payload = await verifyBearerToken(headerOf(request, 'authorization'));
  const userId = typeof payload?.sub === 'string' ? payload.sub : '';
  const tenantId = typeof payload?.tenantId === 'string' ? payload.tenantId : '';
  if (!userId || !tenantId) {
    throw unauthenticated(
      'GraphQL refused: no verified principal on the request. A bearer token with a user and a tenant is required.',
    );
  }
  return { userId, tenantId };
}

/**
 * Put the verified tenant where the context factory reads it, overwriting anything the caller sent.
 * `req.raw.headers` is the object graphql-yoga copies into its Fetch `Request`, so the value the
 * context sees is this one.
 */
export function applyVerifiedTenantHeader(
  req: { raw?: { headers?: Record<string, unknown> }; headers?: Record<string, unknown> },
  tenantId: string | null | undefined,
): void {
  const headers = (req.raw?.headers ?? req.headers) as Record<string, unknown> | undefined;
  if (!headers) return;
  if (typeof tenantId === 'string' && tenantId.length > 0) headers[VERIFIED_TENANT_HEADER] = tenantId;
  else delete headers[VERIFIED_TENANT_HEADER];
}

/** Put the verified user id where the context factory reads it, overwriting anything the caller sent. */
export function applyVerifiedUserHeader(
  req: { raw?: { headers?: Record<string, unknown> }; headers?: Record<string, unknown> },
  userId: string | null | undefined,
): void {
  const headers = (req.raw?.headers ?? req.headers) as Record<string, unknown> | undefined;
  if (!headers) return;
  if (typeof userId === 'string' && userId.length > 0) headers[VERIFIED_USER_HEADER] = userId;
  else delete headers[VERIFIED_USER_HEADER];
}

/** Both halves at once, so a caller cannot set one and forget the other. */
export function applyVerifiedPrincipal(
  req: { raw?: { headers?: Record<string, unknown> }; headers?: Record<string, unknown> },
  principal: GraphQLPrincipal | null | undefined,
): void {
  applyVerifiedTenantHeader(req, principal?.tenantId);
  applyVerifiedUserHeader(req, principal?.userId);
}

/** The user this process verified for the request, or a refusal. */
export function requireVerifiedUser(request: HeaderSource): string {
  const userId = headerOf(request, VERIFIED_USER_HEADER);
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new Error(
      'GraphQL refused: no verified user on the request. The user is set by the server from the ' +
        'authenticated session, never by the caller.',
    );
  }
  return userId;
}

/** The tenant this process verified for the request, or a refusal. */
export function requireVerifiedTenant(request: HeaderSource): string {
  const tenantId = headerOf(request, VERIFIED_TENANT_HEADER);
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new Error(
      'GraphQL refused: no verified tenant on the request. The tenant is set by the server from the ' +
        'authenticated session, never by the caller.',
    );
  }
  return tenantId;
}
