import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';
import { CSRF_COOKIE_NAME, CSRF_CLIENT_COOKIE_NAME, CSRF_HEADER_NAME } from '../lib/csrf-edge';

/**
 * The CSRF check has to be observed where a request meets it, not only in the
 * pure rule: a rule that middleware never calls is the defect this replaces
 * (packages/service-utils/src/csrf.ts was written, never registered, and green
 * by absence). These tests call `middleware` with a real NextRequest.
 */
function req(
  path: string,
  options: { method?: string; cookies?: Record<string, string>; headers?: Record<string, string> } = {}
): NextRequest {
  const cookie = Object.entries(options.cookies ?? {})
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (cookie) headers.cookie = cookie;
  return new NextRequest(new URL(path, 'https://app.nexus-crm.io'), {
    method: options.method ?? 'GET',
    headers,
  });
}

const SESSION = { nexus_session: 'present' };

async function bodyOf(res: Response): Promise<{ success?: boolean; error?: { code?: string; message?: string } }> {
  try {
    return (await res.json()) as { success?: boolean; error?: { code?: string; message?: string } };
  } catch {
    return {};
  }
}

describe('middleware refuses a state-changing request without the CSRF token', () => {
  it('refuses a POST through the /api proxy that carries only the session cookie', async () => {
    const res = await middleware(req('/api/accounts/acc_1', { method: 'POST', cookies: SESSION }));
    expect(res.status).toBe(403);
    const body = await bodyOf(res);
    expect(body.success).toBe(false);
    expect(body.error?.code).toBe('CSRF_INVALID');
    expect(body.error?.message).toContain('CSRF');
  });

  it('refuses a PATCH through a /bff rewrite when the CSRF cookie is not echoed', async () => {
    const res = await middleware(
      req('/bff/crm/accounts/acc_1', {
        method: 'PATCH',
        cookies: { ...SESSION, [CSRF_COOKIE_NAME]: 'token-a' },
      })
    );
    expect(res.status).toBe(403);
    expect((await bodyOf(res)).error?.code).toBe('CSRF_INVALID');
  });

  it('refuses a DELETE whose header does not match the cookie', async () => {
    const res = await middleware(
      req('/api/deals/deal_1', {
        method: 'DELETE',
        cookies: { ...SESSION, [CSRF_COOKIE_NAME]: 'token-a' },
        headers: { [CSRF_HEADER_NAME]: 'token-b' },
      })
    );
    expect(res.status).toBe(403);
    expect((await bodyOf(res)).error?.code).toBe('CSRF_INVALID');
  });
});

describe('middleware accepts the same requests with the token', () => {
  it('passes a POST whose header matches the CSRF cookie', async () => {
    const res = await middleware(
      req('/api/accounts/acc_1', {
        method: 'POST',
        cookies: { ...SESSION, [CSRF_COOKIE_NAME]: 'token-a' },
        headers: { [CSRF_HEADER_NAME]: 'token-a' },
      })
    );
    expect(res.status).not.toBe(403);
    expect(res.headers.get('location')).toBeNull();
  });

  it('passes a PATCH through /bff with the same match', async () => {
    const res = await middleware(
      req('/bff/crm/accounts/acc_1', {
        method: 'PATCH',
        cookies: { ...SESSION, [CSRF_COOKIE_NAME]: 'token-a' },
        headers: { [CSRF_HEADER_NAME]: 'token-a' },
      })
    );
    expect(res.status).not.toBe(403);
  });
});

describe('middleware leaves the callers that cannot carry the token alone', () => {
  it('passes a mutating request with no session cookie (machine caller)', async () => {
    const res = await middleware(req('/api/accounts/acc_1', { method: 'POST' }));
    expect(res.status).not.toBe(403);
  });

  it('passes login, which runs before a session exists', async () => {
    const res = await middleware(req('/bff/auth/login', { method: 'POST', cookies: SESSION }));
    expect(res.status).not.toBe(403);
  });

  it('passes the session refresh route', async () => {
    const res = await middleware(req('/api/auth/session/refresh', { method: 'POST', cookies: SESSION }));
    expect(res.status).not.toBe(403);
  });

  it('still answers an internal service path with 404, not a CSRF 403', async () => {
    const res = await middleware(req('/api/v1/internal/contacts/by-email', { method: 'POST', cookies: SESSION }));
    expect(res.status).toBe(404);
  });
});

describe('middleware arms the client', () => {
  it('issues the cookie pair on a page load that has none', async () => {
    const res = await middleware(req('/dashboard', { cookies: { ...SESSION, nexus_onboarded: '1' } }));
    const setCookie = res.headers.getSetCookie();
    expect(setCookie.some((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`))).toBe(true);
    expect(setCookie.some((c) => c.startsWith(`${CSRF_CLIENT_COOKIE_NAME}=`))).toBe(true);
    expect(setCookie.find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`))).toContain('HttpOnly');
    expect(setCookie.find((c) => c.startsWith(`${CSRF_CLIENT_COOKIE_NAME}=`))).not.toContain('HttpOnly');
  });

  it('does not reissue when the client already holds one', async () => {
    const res = await middleware(
      req('/dashboard', { cookies: { ...SESSION, nexus_onboarded: '1', [CSRF_COOKIE_NAME]: 'token-a' } })
    );
    const setCookie = res.headers.getSetCookie();
    expect(setCookie.some((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`))).toBe(false);
  });
});
