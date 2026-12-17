import { currentInternalServiceToken } from '../../../../../../../packages/service-utils/src/internal-service-token';
import { NextRequest, NextResponse } from 'next/server';

export async function GET(req: NextRequest) {
  const query = req.nextUrl.searchParams;
  const tenant = query.get('tenant') ?? '';
  const id = query.get('quote') ?? '';
  const grant = query.get('grant') ?? '';
  let key: string;
  try { key = currentInternalServiceToken(); } catch { return new NextResponse('Download unavailable', { status: 503 }); }
  if (!key || ![tenant,id].every(value => /^[a-zA-Z0-9_-]{1,128}$/.test(value)) || !/^[a-zA-Z0-9_-]{43}$/.test(grant)) {
    return new NextResponse('Invalid download link', { status: 404 });
  }
  const base = (process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002').replace(/(\/api\/v1)?\/?$/, '');
  const response = await fetch(base + '/api/v1/internal/quote-delivery/' + id, {
    cache: 'no-store', headers: { 'x-service-token': key, 'x-tenant-id': tenant, 'x-package-grant': grant },
  });
  const attachment = response.headers.get('content-disposition');
  if (!response.ok || !attachment?.startsWith('attachment;')) return new NextResponse('The package is unavailable or expired.', { status: 404 });
  return new NextResponse(response.body, { headers: { 'Content-Disposition': attachment, 'Content-Type': 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' } });
}
