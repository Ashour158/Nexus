import { NextRequest, NextResponse } from 'next/server';

async function ledgers(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  const tenant = req.headers.get('x-tenant-id');
  const repair = req.method === 'POST';
  const fail = (status: number) => NextResponse.json({ success: false }, { status });
  if (!authorization) return fail(401);
  if (!tenant || (repair && req.headers.get('x-confirm-reconciliation') !== 'ledgers')) return fail(400);
  try {
    const service = process.env.ANALYTICS_SERVICE_URL || 'http://localhost:3008';
    const response = await fetch(service + '/api/v1/analytics/admin/ledgers', {
      method: repair ? 'POST' : 'GET', cache: 'no-store', redirect: 'error',
      headers: { authorization, 'x-tenant-id': tenant, ...(repair ? { 'x-confirm-reconciliation': 'ledgers' } : {}) },
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) return fail([400, 401, 403, 409].includes(response.status) ? response.status : 503);
    const body = await response.json();
    if (body?.success !== true || typeof body.data?.stalled !== 'boolean') return fail(502);
    const { checked, repaired, mismatches, dealMismatches, stalled } = body.data;
    if (![checked, repaired, mismatches, dealMismatches].every(n => Number.isSafeInteger(n) && n >= 0)
      || checked < mismatches + repaired || mismatches < dealMismatches) return fail(502);
    return NextResponse.json({ success: true, data: { checked, repaired, mismatches, dealMismatches, stalled } },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return fail(503);
  }
}

export { ledgers as GET, ledgers as POST };
