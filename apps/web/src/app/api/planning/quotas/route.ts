import { NextRequest, NextResponse } from 'next/server';
import { forecastHeaders, failure } from '../../forecast/contract';
import { serviceApiBase } from '@/lib/server/service-url';

async function handle(req: NextRequest) {
  const headers = forecastHeaders(req);
  if (!headers) return failure(401, '');
  const base = serviceApiBase(process.env.PLANNING_SERVICE_URL, 'http://localhost:3020');
  const id = req.nextUrl.searchParams.get('id');
  if ((req.method === 'PATCH' || id !== null) && !id?.match(/^[a-z0-9]+$/i)) return failure(400, 'Invalid quota');
  const path = id ? '/' + id + (req.method === 'GET' ? '/history' : '') : req.nextUrl.search;
  try {
    const res = await fetch(base + '/quotas' + path, {
      headers: { ...headers, 'Content-Type': 'application/json' }, method: req.method,
      body: req.method === 'GET' ? undefined : JSON.stringify(await req.json()),
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000),
    });
    return NextResponse.json(await res.json(), { status: res.status, headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return failure(503, 'Quota service unavailable');
  }
}

export { handle as GET, handle as POST, handle as PATCH };
