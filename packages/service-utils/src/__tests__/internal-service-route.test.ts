import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isInternalServiceRoute } from '../internal-service-route.js';

/**
 * The gate that decides whether a request needs a JWT at all.
 *
 * `isInternalServiceRoute` is what the global preHandler consults before it skips JWT
 * verification for internal paths. If it returns true without a valid token, the request
 * reaches an internal surface with no user JWT. So the case that matters most is the first
 * one: with INTERNAL_SERVICE_TOKEN unset, nothing may pass, because an unset variable is what
 * a missing env line produces and that is the state that shipped a fail-open gate twice today.
 */

const TOKEN = 'service-token-value-0123456789abcdef';
const INTERNAL = '/api/v1/internal/reports/summary';

const headers = (value?: string): Record<string, unknown> =>
  value === undefined ? {} : { 'x-service-token': value };

describe('isInternalServiceRoute', () => {
  const saved = process.env.INTERNAL_SERVICE_TOKEN;

  beforeEach(() => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
    delete process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
    else process.env.INTERNAL_SERVICE_TOKEN = saved;
    delete process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS;
  });

  it('REFUSES an internal path when the token is unset, even with a token presented', () => {
    expect(isInternalServiceRoute(INTERNAL, headers(TOKEN))).toBe(false);
  });

  it('refuses an internal path when the token is unset and no header is presented', () => {
    expect(isInternalServiceRoute(INTERNAL, headers())).toBe(false);
    expect(isInternalServiceRoute(INTERNAL, undefined)).toBe(false);
  });

  it('accepts an internal path with the matching token', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    expect(isInternalServiceRoute(INTERNAL, headers(TOKEN))).toBe(true);
  });

  it('refuses an internal path with a wrong token', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    expect(isInternalServiceRoute(INTERNAL, headers('wrong'))).toBe(false);
  });

  it('refuses an internal path with no header when a token is configured', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    expect(isInternalServiceRoute(INTERNAL, headers())).toBe(false);
  });

  it('is false for a non-internal path even with a valid token', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    expect(isInternalServiceRoute('/api/v1/deals', headers(TOKEN))).toBe(false);
  });

  it('matches on the path with the query string removed', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    expect(isInternalServiceRoute(`${INTERNAL}?tenant=x`, headers(TOKEN))).toBe(true);
  });

  it('accepts the previous token during a dual-accept window', () => {
    process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
    process.env.INTERNAL_SERVICE_TOKEN_PREVIOUS = 'previous-token-value';
    expect(isInternalServiceRoute(INTERNAL, headers('previous-token-value'))).toBe(true);
  });
});
