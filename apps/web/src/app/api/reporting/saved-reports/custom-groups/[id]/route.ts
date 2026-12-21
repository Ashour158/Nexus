import { NextRequest, NextResponse } from 'next/server';

const R = process.env.REPORTING_SERVICE_URL || 'http://localhost:3021';

export async function GET(req: NextRequest, { params: pendingParams }: { params: Promise<{ id: string }> }) {
  const params = await pendingParams;
  const res = await fetch(`${R}/api/v1/saved-reports/custom-groups/${encodeURIComponent(params.id)}${req.nextUrl.search}`, {
    headers: {
      'x-tenant-id': req.headers.get('x-tenant-id') ?? 'default',
      authorization: req.headers.get('authorization') ?? '',
    },
    cache: 'no-store',
  });
  const bytes = await res.arrayBuffer();
  return new NextResponse(bytes, {
    status: res.status,
    headers: {
      'Content-Type': res.headers.get('content-type') ?? 'application/octet-stream',
      'Cache-Control': 'private, no-store',
      ...(res.ok && res.headers.has('content-disposition') ? { 'Content-Disposition': res.headers.get('content-disposition') ?? 'attachment' } : {}),
    },
  });
}
