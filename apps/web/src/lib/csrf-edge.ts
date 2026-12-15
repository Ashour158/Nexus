/**
 * CSRF protection for the browser origin, enforced at the edge.
 *
 * WHY HERE AND NOT IN THE SERVICES
 * The browser never talks to a service. It calls one of the Next proxy routes
 * under src/app/api, or a /bff rewrite, and those forward only the
 * `authorization` header (see src/app/api/accounts/[id]/route.ts). The session
 * cookie is ambient at this edge and nowhere else, so a double-submit check is
 * the only place a real browser can satisfy it and a cross-site form post
 * cannot.
 *
 * `packages/service-utils/src/csrf.ts` implements the same double-submit
 * pattern as a Fastify plugin and has never been registered anywhere. Wiring it
 * into a service would refuse every mutating request the web app makes, because
 * the services never see these cookies, and its exemption list matches bare
 * `/auth/login` rather than the real `/bff/auth/login`, so it would refuse login
 * as well. It is left in place, unused, for a follow-up that deletes it.
 *
 * THE RULE
 *   - Safe methods pass.
 *   - A request with no session cookie passes: there is no ambient credential to
 *     ride, so a machine caller or a server-side fetch is not a CSRF risk.
 *   - A mutating request that carries a session cookie must echo the CSRF cookie
 *     in `x-csrf-token`. Missing or mismatched is refused with a body that names
 *     CSRF, not a generic 403 from something else.
 *   - Auth endpoints and webhooks are exempt: login runs before a session
 *     exists, and a webhook has no browser session at all.
 *   - A response that found no CSRF cookie issues a fresh pair, so the first
 *     page load arms the client before any click can mutate. The client already
 *     echoes the readable cookie in the header (src/lib/api-client.ts), so no
 *     client change is needed.
 */

export const CSRF_COOKIE_NAME = 'csrf_token';
export const CSRF_CLIENT_COOKIE_NAME = 'csrf_token_client';
export const CSRF_HEADER_NAME = 'x-csrf-token';
export const CSRF_ERROR_CODE = 'CSRF_INVALID';
export const CSRF_ERROR_MESSAGE = 'CSRF token missing or mismatched. Reload the page and try again.';
export const CSRF_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Cookies whose presence means the browser has an ambient credential. */
const SESSION_COOKIE_NAMES = ['nexus_session', 'nexus_token'];

/**
 * Paths that cannot be CSRF-protected and must not be refused.
 *
 * `/api/auth/` and `/bff/auth/` cover login, register, refresh, logout and the
 * SAML callbacks: the refresh route runs on a session that is about to be
 * rotated, so refusing it for a missing token would log everyone out.
 */
const EXEMPT_PREFIXES = ['/api/auth/', '/bff/auth/', '/api/v1/webhooks/', '/api/esign/webhook'];

export interface CsrfRequestShape {
  method: string;
  pathname: string;
  /** Reads a request cookie by name; returns undefined when absent. */
  cookie: (name: string) => string | undefined;
  header: string | null | undefined;
}

export type CsrfDecision =
  | { action: 'pass'; issueToken: boolean }
  | { action: 'refuse'; code: typeof CSRF_ERROR_CODE };

/** True when this path is exempt from the CSRF check. */
export function isCsrfExemptPath(pathname: string): boolean {
  return EXEMPT_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix));
}

/**
 * Decide what to do with a request. Pure, so it can be tested without Next, and
 * called from `middleware` for the request itself.
 */
export function decideCsrf(input: CsrfRequestShape): CsrfDecision {
  const csrfCookie = input.cookie(CSRF_COOKIE_NAME);
  const issueToken = typeof csrfCookie !== 'string' || csrfCookie.length === 0;

  if (SAFE_METHODS.has(input.method.toUpperCase())) return { action: 'pass', issueToken };
  if (isCsrfExemptPath(input.pathname)) return { action: 'pass', issueToken };

  const hasSession = SESSION_COOKIE_NAMES.some((name) => (input.cookie(name) ?? '').length > 0);
  if (!hasSession) return { action: 'pass', issueToken };

  const header = input.header;
  if (issueToken || typeof header !== 'string' || header.length === 0 || header !== csrfCookie) {
    return { action: 'refuse', code: CSRF_ERROR_CODE };
  }
  return { action: 'pass', issueToken };
}

/** A fresh token: 32 random bytes, base64url, edge-safe (no node:crypto here). */
export function newCsrfToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface CsrfCookie {
  name: string;
  value: string;
  httpOnly: boolean;
}

/**
 * The cookie pair a response carries: the server's copy, unreadable by script,
 * and the readable copy the client echoes in the header. Both hold the same
 * value, so the comparison at the edge is between the header and the copy a
 * cross-site page cannot read.
 */
export function csrfCookies(token: string = newCsrfToken()): CsrfCookie[] {
  return [
    { name: CSRF_COOKIE_NAME, value: token, httpOnly: true },
    { name: CSRF_CLIENT_COOKIE_NAME, value: token, httpOnly: false },
  ];
}
