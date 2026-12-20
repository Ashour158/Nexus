import { NextRequest, NextResponse } from 'next/server';

export async function GET(req: NextRequest) {
  const base = process.env.EMAIL_SYNC_SERVICE_URL || 'http://localhost:3026';
  const verifier = req.cookies.get('nexus_outlook')?.value;
  const state = req.nextUrl.searchParams.get('state');
  const code = req.nextUrl.searchParams.get('code');
  const finish = (ok: boolean) => {
    const response = NextResponse.redirect(new URL(ok ? '/inbox' : '/inbox?outlook=failed', req.url));
    response.cookies.set('nexus_outlook', '', { path: '/api/email/oauth/outlook/callback', maxAge: 0 });
    return response;
  };
  if (!code || !state || !verifier) return finish(false);
  try {
    const res = await fetch(base + '/connection/outlook/callback', {
      method: 'POST', cache: 'no-store',
      headers: { authorization: req.headers.get('authorization') ?? '', 'content-type': 'application/json' },
      body: JSON.stringify({ code, state, verifier }),
    });
    return finish(res.ok);
  } catch {
    return finish(false);
  }
}
