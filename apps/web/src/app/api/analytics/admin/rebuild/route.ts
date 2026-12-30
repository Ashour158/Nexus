import { NextRequest, NextResponse } from 'next/server';

// Middleware promotes the HttpOnly session to Authorization. Analytics verifies
// the signed actor, permission and tenant. Never accept a tenant in the body.
export async function POST(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  const tenant = req.headers.get('x-tenant-id');
  const fail = (status: number, code: string) =>
    NextResponse.json({ success: false, error: { code } }, { status });
  if (!authorization) return fail(401, 'SESSION_REQUIRED');
  if (!tenant || req.headers.get('x-confirm-reconciliation') !== 'deals') {
    return fail(400, 'CONFIRMATION_REQUIRED');
  }
  try {
    const service = process.env.ANALYTICS_SERVICE_URL || 'http://localhost:3008';
    const response = await fetch(service + '/api/v1/analytics/admin/rebuild', {
      method: 'POST', cache: 'no-store', redirect: 'error',
      headers: { authorization, 'x-tenant-id': tenant },
      signal: AbortSignal.timeout(60000),
    });
    const body = await response.json();
    if (!response.ok && response.status !== 409) {
      return fail(response.status, 'RECONCILIATION_FAILED');
    }
    const { rebuilt, open, closed, orphaned, mismatches } = body.data;
    const counts = { rebuilt, open, closed, orphaned, mismatches };
    if (!Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0)) {
      return fail(502, 'INVALID_RESULT');
    }
    const success = response.ok && body.success === true && !orphaned && !mismatches;
    return NextResponse.json({ success, data: counts }, { status: success ? 200 : 409 });
  } catch {
    return fail(503, 'RECONCILIATION_UNAVAILABLE');
  }
}
