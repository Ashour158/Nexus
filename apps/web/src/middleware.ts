/**
 * Next.js middleware — server-side route protection.
 *
 * Redirects unauthenticated requests to /login.  The coarse-grained
 * session cookie `nexus_session` is set on successful login and cleared
 * on logout.  Fine-grained authorization still happens at the API layer
 * via the Bearer token this middleware attaches from the HttpOnly
 * `nexus_token` cookie when proxying /api/* (RR-H10).
 */

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  CSRF_COOKIE_MAX_AGE_SECONDS,
  CSRF_ERROR_CODE,
  CSRF_ERROR_MESSAGE,
  CSRF_HEADER_NAME,
  csrfCookies,
  decideCsrf,
} from '@/lib/csrf-edge';

/**
 * Transparent access-token refresh (the "BFF session-refresh gap").
 *
 * `api-client` single-flights /api/auth/session/refresh on 401, but ~180 call
 * sites use raw fetch('/bff/...') / fetch('/api/...') and get no such recovery:
 * once the ~15m JWT dies (laptop sleep, throttled tab), every one of them fails
 * until a hard re-login. Middleware is the single choke point that already
 * attaches the Bearer for those paths, so refresh HERE: decode the JWT's exp
 * (no signature check — timing only; the backend still verifies), and when the
 * token is dead but a refresh cookie exists, rotate server-side and attach the
 * fresh Bearer to the same request. Rotation is single-flighted per refresh
 * token because auth-service invalidates a refresh token on first use —
 * concurrent expired requests must share one rotation, not race it.
 */
const TOKEN_COOKIE = 'nexus_token';
const REFRESH_COOKIE = 'nexus_refresh';
const ACCESS_MAX_AGE_SECONDS = 60 * 20;
const REFRESH_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;
const COOKIE_BASE = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict' as const,
  path: '/',
};

function jwtExpiresWithinSeconds(token: string, seconds: number): boolean {
  try {
    // atob, not Buffer — middleware compiles for the edge runtime.
    const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(b64)) as { exp?: number };
    if (typeof payload.exp !== 'number') return false;
    return payload.exp * 1000 - Date.now() < seconds * 1000;
  } catch {
    return false; // unparsable — attach as-is and let the backend reject it
  }
}

type RotatedPair = { accessToken: string; refreshToken?: string } | {failed:401|503};
const inflightRefresh = new Map<string, Promise<RotatedPair>>();

async function rotateTokens(refreshToken: string): Promise<RotatedPair> {
  const existing = inflightRefresh.get(refreshToken);
  if (existing) return existing;

  const authBase = process.env.AUTH_SERVICE_URL
    ? `${process.env.AUTH_SERVICE_URL}/api/v1`
    : process.env.NEXT_PUBLIC_AUTH_URL ?? 'http://localhost:3000/api/v1';

  const p = (async (): Promise<RotatedPair> => {
    try {
      const upstream = await fetch(`${authBase}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
        cache: 'no-store',
      });
      if (!upstream.ok) return {failed:upstream.status===401||upstream.status===403?401:503};
      const body = (await upstream.json().catch(() => null)) as {
        data?: { accessToken?: string; refreshToken?: string };
      } | null;
      const accessToken = body?.data?.accessToken;
      if (!accessToken) return {failed:503};
      return { accessToken, refreshToken: body?.data?.refreshToken };
    } catch {
      return {failed:503};
    } finally {
      // Keep the settled promise briefly so bursts arriving right after
      // settlement still share the result instead of re-rotating.
      setTimeout(() => inflightRefresh.delete(refreshToken), 5000);
    }
  })();

  inflightRefresh.set(refreshToken, p);
  return p;
}

/**
 * True when a request path would land on a service's /api/v1/internal/* surface
 * through the /bff rewrite or the /api proxy. Checks every segment, not just the
 * one after the domain, so /bff/crm/contacts/../internal and deeper shapes are
 * caught, and lowercases first because the upstream routers match
 * case-insensitively.
 */
function isInternalPath(pathname: string): boolean {
  // Check the raw path AND its decoded form: a percent-encoded separator
  // (/bff/crm/internal%2Fcontacts) or an encoded letter (%69nternal) would slip
  // past a segment split on the raw string, and Next does not decode before
  // middleware runs. Malformed escapes keep the raw form only — the raw segment
  // check still applies to it.
  const candidates = [pathname];
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded !== pathname) candidates.push(decoded);
  } catch {
    // Malformed escape sequence: fall through with the raw path.
  }

  for (const candidate of candidates) {
    const segments = candidate.toLowerCase().split('/').filter(Boolean);
    if (segments[0] !== 'bff' && segments[0] !== 'api') continue;
    // Exact segment match, never a substring: /api/admin/audit/internal-operations
    // is a real web route and must keep working, while /api/v1/internal is not.
    if (segments.includes('internal')) return true;
  }
  return false;
}

const PUBLIC_PATHS = [
  '/login',
  '/register',
  '/health',
  '/version',
  '/bff',
  '/_next',
  '/favicon.ico',
  '/manifest.webmanifest',
  '/sw.js',
  '/offline.html',
];

// Opt-in only — must explicitly set NEXT_PUBLIC_DEV_AUTH_BYPASS=true to enable
const DEV_AUTH_BYPASS = process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS === 'true';

/**
 * The customer portal is token-addressed, not session-addressed: a quote
 * recipient holds a link and no account, so the page must be reachable without a
 * session or the quote can never be accepted.
 *
 * The match is the token's own shape, not the path's depth. PortalToken.token is
 * `@default(cuid())` (services/portal-service/prisma/schema.prisma:14), and a
 * cuid is a leading "c" plus 24 lowercase alphanumerics. Depth would not do:
 * route groups do not appear in the URL, so the internal branding screen at
 * src/app/(dashboard)/portal/settings/page.tsx is served at /portal/settings —
 * one segment under /portal, exactly the shape of a customer link. A cuid cannot
 * be "settings", so this rule publishes the customer page and nothing else.
 *
 * __tests__/portal-public-paths.test.ts asserts both halves, and also reads the
 * Prisma schema, so changing the token format reds the test instead of quietly
 * opening a page.
 */
// createToken explicitly mints UUIDv4 strings; older records retain the schema's cuid.
const PUBLIC_PORTAL_TOKEN = /^\/portal\/(?:c[0-9a-z]{24}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\/?$/;

/** True when a path may be served without a session. Exported so it can be tested. */
export function isPublicPath(pathname: string): boolean {
  if (/^\/(?:accept-invitation|forgot-password|reset-password)\/?$/.test(pathname)) return true;
  if (pathname === '/customer' || pathname === '/customer/' || PUBLIC_PORTAL_TOKEN.test(pathname)) return true;
  if (/^\/(?:deal-room|schedule|book)\/[^/]+\/?$/.test(pathname) ||
      /^\/legal\/(?:privacy|terms)\/?$/.test(pathname)) return true;
  return PUBLIC_PATHS.some((p) => pathname.startsWith(p));
}

/**
 * CSRF, then the request handling below.
 *
 * The check lives here because the session cookie is ambient only at this edge:
 * the browser calls these /api and /bff paths, and the services behind them
 * never see a cookie. Internal service paths are excluded because they are
 * refused outright below, and answering them with a 403 that describes our
 * CSRF state would replace a 404 with a signal nobody should get.
 */
export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isInternalPath(pathname)) return handleRequest(request);

  const decision = decideCsrf({
    method: request.method,
    pathname,
    cookie: (name) => request.cookies.get(name)?.value,
    header: request.headers.get(CSRF_HEADER_NAME),
  });

  if (decision.action === 'refuse') {
    return NextResponse.json(
      { success: false, error: { code: CSRF_ERROR_CODE, message: CSRF_ERROR_MESSAGE } },
      { status: 403 }
    );
  }

  const response = await handleRequest(request);
  if (decision.issueToken) {
    for (const cookie of csrfCookies()) {
      response.cookies.set({
        name: cookie.name,
        value: cookie.value,
        httpOnly: cookie.httpOnly,
        sameSite: 'strict',
        secure: process.env.NODE_ENV === 'production',
        path: '/',
        maxAge: CSRF_COOKIE_MAX_AGE_SECONDS,
      });
    }
  }
  return response;
}

async function handleRequest(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Send the bare root to the executive dashboard in middleware. Rendering the
  // root `/` page segment hits a Next.js standalone-output bug (undefined client
  // reference manifest → "Cannot read properties of undefined (reading
  // 'clientModules'/'entryCSSFiles')") that 500s regardless of page content, so
  // never render it. /dashboard then runs the normal auth check below.
  if (pathname === '/') {
    return NextResponse.redirect(new URL('/dashboard', request.url));
  }

  // The next.config rewrites proxy /bff/<domain>/:path* straight onto
  // /api/v1/:path* of the backing service, so a browser-reachable URL like
  // /bff/crm/internal/contacts/by-email reaches crm-service's internal route.
  // Those routes authenticate with the shared x-service-token header, which no
  // browser holds — but any request that carries the secret would be served,
  // and that secret grants every tenant. Nothing in the product calls an
  // internal route from a browser, so refuse the path at the edge before the
  // rewrite can forward it. Segment match, case-insensitive, because Express
  // routes are case-insensitive by default (/bff/crm/INTERNAL/... would match
  // upstream) and because a deeper segment would otherwise slip past.
  if (isInternalPath(pathname)) {
    return new NextResponse('Not Found', { status: 404 });
  }

  // Keep explicit public integration credentials independent of a browser login.
  if (pathname.startsWith('/api/v1/ext/v1/') || pathname.startsWith('/bff/integration/ext/v1/')) {
    const headers = new Headers(request.headers);
    headers.delete('cookie');
    return NextResponse.next({ request: { headers } });
  }

  // The Next.js /api/* proxy handlers forward the incoming Authorization header
  // to backend services, but browser calls to /api/* are plain fetch() with no
  // token — the raw JWT lives ONLY in the HttpOnly `nexus_token` cookie
  // (RR-H10), unreadable by client JS. Middleware runs server-side and CAN read
  // that HttpOnly cookie, so we attach the Bearer header here (overriding any
  // optimistic client-set header) — otherwise every
  // reporting/analytics/finance/etc call 401s. This is the BFF's server-side
  // token-attach point: the token never transits through client JavaScript.
  //
  // /bff/* (the next.config rewrite proxies every prod service call rides on)
  // needs the same attach: after a hard reload the in-memory store token is
  // gone by design, and without this every /bff call 401s → the axios
  // interceptor force-logs the user out. Modified request headers propagate
  // through rewrites, so the upstream service receives the Bearer.
  if (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/bff' ||
    pathname.startsWith('/bff/')
  ) {
    const token = request.cookies.get(TOKEN_COOKIE)?.value;
    const refreshCookie = request.cookies.get(REFRESH_COOKIE)?.value;

    // Focus refreshes, axios retries and simultaneous data requests must
    // join the same rotation. Do not rotate during logout or session creation.
    if (pathname === '/api/auth/session' && request.method === 'DELETE' && refreshCookie) {
      inflightRefresh.delete(refreshCookie);
    }
    const explicitRefresh = pathname === '/api/auth/session/refresh' && request.method === 'POST';
    const isSessionRoute = pathname.startsWith('/api/auth/session');
    if (refreshCookie && (explicitRefresh || (!isSessionRoute && (!token || jwtExpiresWithinSeconds(token, 10))))) {
      const rotated = await rotateTokens(refreshCookie);
      if ('failed' in rotated) {
        const failure=NextResponse.json({success:false,error: rotated.failed===401?'Refresh rejected':'Sign-in service unavailable'},{status:rotated.failed});
        if(rotated.failed===401){
          for(const name of [TOKEN_COOKIE,REFRESH_COOKIE]){
            failure.cookies.set({name,value:'',...COOKIE_BASE,maxAge:0});
          }
        }
        return failure;
      } else {
        // 307 back to the SAME URL with the rotated cookies. Set-Cookie from a
        // pass-through response does not survive the external /bff rewrite
        // (verified live: rotation worked but the browser kept the consumed
        // refresh token, so the very next call 401'd). A redirect response
        // always carries middleware cookies; browsers and fetch() retry the
        // request automatically — with the fresh nexus_token, this branch is
        // then skipped, so no loop.
        const res = explicitRefresh
          ? NextResponse.json({ success: true })
          : NextResponse.redirect(request.url, 307);
        res.cookies.set({
          name: TOKEN_COOKIE,
          value: rotated.accessToken,
          ...COOKIE_BASE,
          maxAge: ACCESS_MAX_AGE_SECONDS,
        });
        if (rotated.refreshToken) {
          res.cookies.set({
            name: REFRESH_COOKIE,
            value: rotated.refreshToken,
            ...COOKIE_BASE,
            maxAge: REFRESH_MAX_AGE_SECONDS,
          });
        }
        return res;
      }
    }

    if (token) {
      const headers = new Headers(request.headers);
      headers.set('authorization', `Bearer ${token}`);
      return NextResponse.next({ request: { headers } });
    }
    return NextResponse.next();
  }

  // Allow public assets and API routes unconditionally
  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  // Allow static file extensions
  if (/\.(?:png|jpg|jpeg|gif|svg|ico|css|js|woff2?)$/.test(pathname)) {
    return NextResponse.next();
  }

  const session = request.cookies.get('nexus_session');

  if (!session && DEV_AUTH_BYPASS) {
    const response = NextResponse.next();
    response.cookies.set({
      name: 'nexus_session',
      value: 'dev-preview',
      path: '/',
      maxAge: 60 * 60 * 24,
      sameSite: 'lax',
    });
    return response;
  }

  if (!session) {
    const loginUrl = new URL('/login', request.url);
    // Preserve the original destination so we can redirect back after login
    loginUrl.searchParams.set('redirect', pathname + request.nextUrl.search);
    return NextResponse.redirect(loginUrl);
  }

  // First-run onboarding — send authenticated users who have neither completed
  // nor yet seen the wizard to /onboarding. Two cookies keep this loop-free:
  //   nexus_onboarded       → wizard finished (set on completion)
  //   nexus_onboarding_seen → wizard visited at least once (set on mount)
  // Once either is present, or the user is already on /onboarding, we never
  // force the redirect again — so "Skip onboarding" (which lands on /dashboard)
  // cannot bounce back into a loop.
  const onboardingDone = request.cookies.get('nexus_onboarded')?.value === '1';
  const onboardingSeen = request.cookies.get('nexus_onboarding_seen')?.value === '1';
  if (!onboardingDone && !onboardingSeen && !pathname.startsWith('/onboarding')) {
    return NextResponse.redirect(new URL('/onboarding', request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|svg|css|js|woff2?)$).*)'],
};
