import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

/**
 * Self-service password change.
 *
 * auth-service serves POST /api/v1/auth/change-password (current + new password,
 * the second half of the invite flow). The profile page used to link straight at
 * this path with an <a href>, and nothing served it: the auth BFF has catch-alls
 * for profile/* and data-ownership/*, and this path is outside both, so the
 * button 404'd. The bearer is forwarded unchanged; the service decides.
 */
const AUTH_URL = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://auth-service:3000');

export async function POST(req: NextRequest) {
  const auth = req.headers.get('authorization');
  if (!auth) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });

  const body = await req.text();
  try {
    const res = await fetch(`${AUTH_URL}/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: auth },
      body,
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  } catch {
    return NextResponse.json(
      { success: false, error: { message: 'The auth service is unreachable' } },
      { status: 503 }
    );
  }
}
