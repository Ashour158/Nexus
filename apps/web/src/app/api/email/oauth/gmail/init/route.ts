import { NextRequest, NextResponse } from 'next/server';

export async function GET(req: NextRequest) {
  const base = process.env.EMAIL_SYNC_SERVICE_URL || 'http://localhost:3026';
  const failure = (reason: string) => NextResponse.redirect(new URL('/inbox?gmail=' + reason, req.url));
  try {
    const res = await fetch(base + '/connection/gmail/init', {
      method: 'POST', headers: { authorization: req.headers.get('authorization') ?? '' }, cache: 'no-store',
    });
    if (!res.ok) return failure(res.status === 503 ? 'disabled' : 'failed');
    const { url, verifier } = await res.json();
    if (!verifier || new URL(url).origin !== 'https://accounts.google.com') return failure('failed');
    const response = NextResponse.redirect(url);
    response.cookies.set('nexus_gmail', verifier, {
      httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax',
      maxAge: 600, path: '/api/email/oauth/gmail/callback',
    });
    return response;
  } catch {
    return failure('failed');
  }
}
