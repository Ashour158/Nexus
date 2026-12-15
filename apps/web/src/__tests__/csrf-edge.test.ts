import { describe, expect, it } from 'vitest';
import {
  CSRF_COOKIE_NAME,
  CSRF_ERROR_CODE,
  csrfCookies,
  decideCsrf,
  isCsrfExemptPath,
  newCsrfToken,
  type CsrfRequestShape,
} from '../lib/csrf-edge';

/** Build the shape the middleware hands to the rule. */
function shape(overrides: Partial<CsrfRequestShape> & { cookies?: Record<string, string> }): CsrfRequestShape {
  const cookies = overrides.cookies ?? {};
  return {
    method: overrides.method ?? 'POST',
    pathname: overrides.pathname ?? '/api/accounts/acc_1',
    cookie: (name: string) => cookies[name],
    header: overrides.header,
  };
}

describe('decideCsrf', () => {
  it('passes a safe method even with a session and no token', () => {
    const decision = decideCsrf(shape({ method: 'GET', cookies: { nexus_session: '1' } }));
    expect(decision).toEqual({ action: 'pass', issueToken: true });
  });

  it('passes a mutating request that carries no session cookie', () => {
    const decision = decideCsrf(shape({ method: 'POST', cookies: {} }));
    expect(decision.action).toBe('pass');
  });

  it('refuses a mutating request with a session cookie and no CSRF cookie', () => {
    const decision = decideCsrf(shape({ method: 'POST', cookies: { nexus_session: '1' } }));
    expect(decision).toEqual({ action: 'refuse', code: CSRF_ERROR_CODE });
  });

  it('refuses a mutating request with a session cookie and no header', () => {
    const decision = decideCsrf(
      shape({ method: 'PATCH', cookies: { nexus_session: '1', [CSRF_COOKIE_NAME]: 'token-a' } })
    );
    expect(decision).toEqual({ action: 'refuse', code: CSRF_ERROR_CODE });
  });

  it('refuses a mismatched header', () => {
    const decision = decideCsrf(
      shape({
        method: 'DELETE',
        cookies: { nexus_session: '1', [CSRF_COOKIE_NAME]: 'token-a' },
        header: 'token-b',
      })
    );
    expect(decision).toEqual({ action: 'refuse', code: CSRF_ERROR_CODE });
  });

  it('passes a matching header', () => {
    const decision = decideCsrf(
      shape({
        method: 'POST',
        cookies: { nexus_token: 'jwt', [CSRF_COOKIE_NAME]: 'token-a' },
        header: 'token-a',
      })
    );
    expect(decision).toEqual({ action: 'pass', issueToken: false });
  });

  it('treats a session cookie that is present but empty as absent', () => {
    const decision = decideCsrf(shape({ method: 'POST', cookies: { nexus_session: '' } }));
    expect(decision.action).toBe('pass');
  });

  it('exempts auth and webhook paths', () => {
    for (const pathname of [
      '/bff/auth/login',
      '/bff/auth/refresh',
      '/api/auth/session/refresh',
      '/api/esign/webhook',
    ]) {
      expect(isCsrfExemptPath(pathname)).toBe(true);
      expect(decideCsrf(shape({ pathname, cookies: { nexus_session: '1' } })).action).toBe('pass');
    }
  });

  it('does not exempt a path that merely starts with an exempt word', () => {
    expect(isCsrfExemptPath('/api/authority/x')).toBe(false);
    expect(decideCsrf(shape({ pathname: '/api/authority/x', cookies: { nexus_session: '1' } })).action).toBe(
      'refuse'
    );
  });
});

describe('csrfCookies', () => {
  it('issues a matching pair, one of them unreadable by script', () => {
    const token = newCsrfToken();
    const cookies = csrfCookies(token);
    expect(cookies).toHaveLength(2);
    expect(cookies[0]?.httpOnly).toBe(true);
    expect(cookies[1]?.httpOnly).toBe(false);
    expect(new Set(cookies.map((c) => c.value)).size).toBe(1);
  });

  it('generates a distinct token each time', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => newCsrfToken()));
    expect(tokens.size).toBe(50);
  });
});
