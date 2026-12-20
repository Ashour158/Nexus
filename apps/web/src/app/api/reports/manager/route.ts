import { NextRequest, NextResponse } from 'next/server';
import { forecastHeaders, failure } from '../../forecast/contract';
import { serviceApiBase } from '@/lib/server/service-url';

export async function GET(req: NextRequest) {
  const headers = forecastHeaders(req);
  if (!headers) return failure(401, '');
  const base = serviceApiBase(process.env.REPORTING_SERVICE_URL, 'http://localhost:3021');
  try {
    const res = await fetch(base + '/reports/manager' + req.nextUrl.search, {
      headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return failure(res.status, 'Manager report unavailable');
    return NextResponse.json(await res.json(), { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return failure(503, 'Manager report unavailable');
  }
}
