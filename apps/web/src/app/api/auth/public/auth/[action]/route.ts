import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

type Context = { params: Promise<{ action: string }> };

// Public sign-in stays on the web origin, including when Auth is on a private network.
async function forward(request: NextRequest, context: Context) {
  const { action } = await context.params;
  const lookup = request.method === 'GET';
  if (lookup ? action !== 'workspaces' : !['login', 'register'].includes(action)) {
    return NextResponse.json({ success: false }, { status: 404 });
  }
  const origin = request.headers.get('origin');
  if (!lookup && origin && (origin === 'null' || URL.parse(origin)?.host !== request.headers.get('host'))) {
    return NextResponse.json({ success: false }, { status: 403 });
  }
  const base = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://auth-service:3000');
  const url = new URL(base + '/auth/' + action);
  if (lookup) url.searchParams.set('email', request.nextUrl.searchParams.get('email') ?? '');
  try {
    const result = await fetch(url, {
      method: request.method,
      body: lookup ? undefined : await request.text(),
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    if (result.status === 429) {
      const delay = result.headers.get('retry-after') ?? result.headers.get('retry-after-strict');
      if (delay && (/^\d+$/.test(delay) || Number.isFinite(Date.parse(delay)))) headers.set('Retry-After', delay);
      return NextResponse.json({ success: false, error: 'Too many sign-in attempts.' }, { status: 429, headers });
    }
    return NextResponse.json(await result.json(), {
      status: result.status, headers,
    });
  } catch {
    return NextResponse.json({ success: false, error: 'Sign-in service unavailable. Please retry.' }, { status: 503 });
  }
}
export { forward as GET, forward as POST };
