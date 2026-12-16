import { NextRequest, NextResponse } from 'next/server';

const R = process.env.REPORTING_SERVICE_URL;

/** Streams a CSV or XLSX export from the reporting service, unchanged. */
export async function GET(req: NextRequest, { params: pendingParams }: { params: Promise<{ key: string }> }) {
  const params = await pendingParams;
  if (!R) {
    return NextResponse.json(
      { error: 'SERVICE_UNAVAILABLE', message: 'Reporting service is not configured.' },
      { status: 503 }
    );
  }

  const qs = req.nextUrl.searchParams.toString();
  try {
    const res = await fetch(`${R}/api/v1/reports/sales/${params.key}/export${qs ? `?${qs}` : ''}`, {
      headers: {
        'x-tenant-id': req.headers.get('x-tenant-id') ?? 'default',
        authorization: req.headers.get('authorization') ?? '',
      },
      cache: 'no-store',
    });

    if (!res.ok) {
      const text = await res.text();
      return NextResponse.json(
        { error: 'UPSTREAM_ERROR', message: text.slice(0, 500) },
        { status: res.status }
      );
    }

    return new NextResponse(await res.arrayBuffer(), {
      status: 200,
      headers: {
        'content-type': res.headers.get('content-type') ?? 'application/octet-stream',
        'content-disposition': res.headers.get('content-disposition') ?? 'attachment',
        'cache-control': 'no-store',
      },
    });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        error: 'SERVICE_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Failed to reach the reporting service',
      },
      { status: 503 }
    );
  }
}
