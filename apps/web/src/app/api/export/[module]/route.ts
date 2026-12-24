import { serviceApiBase } from '@/lib/server/service-url';
import { NextRequest, NextResponse } from 'next/server';

// Generic authenticated export proxy. The browser must NOT call data-service
// (localhost:3015) directly — that is cross-origin and unauthenticated. This
// same-origin BFF route forwards the bearer token to the data-service export
// endpoint (POST /api/v1/export/:module, permission-gated) and streams the file
// back.
const DATA_SERVICE = serviceApiBase(process.env.DATA_SERVICE_URL, 'http://localhost:3015');

export async function POST(req: NextRequest, { params: pendingParams }: { params: Promise<{ module: string }> }) {
  const params = await pendingParams;
  const auth = req.headers.get('authorization');
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const moduleName = encodeURIComponent(params.module);
  const body = await req.text();
  const upstream = await fetch(`${DATA_SERVICE}/export/${moduleName}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: auth,
      ...(req.headers.has('x-tenant-id') ? { 'x-tenant-id': req.headers.get('x-tenant-id')! } : {}),
    },
    body: body || '{}',
  });

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    return NextResponse.json(
      { error: 'Export failed', detail: detail.slice(0, 500) },
      { status: upstream.status },
    );
  }

  const buf = await upstream.arrayBuffer();
  const csv = upstream.headers.get('content-type')?.startsWith('text/csv');
  const hasBom = buf.byteLength >= 3 && new DataView(buf).getUint16(0) === 0xefbb && new Uint8Array(buf)[2] === 0xbf;
  return new NextResponse(csv && !hasBom ? new Blob(['\uFEFF', buf]) : buf, {
    status: 200,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Export-Rows': upstream.headers.get('x-export-rows') ?? '',
      'Content-Type': upstream.headers.get('content-type') ?? 'application/octet-stream',
      'Content-Disposition':
        upstream.headers.get('content-disposition') ?? `attachment; filename="${params.module}-export"`,
    },
  });
}
