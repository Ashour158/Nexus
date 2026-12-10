import { verifyInternalServiceToken } from './internal-service-token.js';

/**
 * Path and gate for the routes that authenticate themselves with the shared service token.
 *
 * Extracted from server.ts so it can be tested without standing up Fastify: this function
 * decides whether a request needs a JWT at all, and "behaviour-preserving by inspection" is
 * not an argument anyone should accept for the thing that can bypass authentication.
 */

/** The path with any query string removed. */
export function pathOnly(url: string): string {
  const i = url.indexOf('?');
  return i === -1 ? url : url.slice(0, i);
}

/**
 * True when this request is an internal service-to-service call carrying a valid token.
 *
 * The comparison itself lives in internal-service-token.ts. This function only decides which
 * paths are candidates; the token decides the rest. With the token unset every internal path
 * returns false here, so the global JWT preHandler does NOT bypass and the request must still
 * present a user JWT.
 */
export function isInternalServiceRoute(url: string, headers: Record<string, unknown> | undefined): boolean {
  const path = pathOnly(url);
  if (!(path.startsWith('/api/v1/internal/') || path.startsWith('/internal/'))) {
    return false;
  }
  return verifyInternalServiceToken(headers?.['x-service-token']);
}
