import { NextRequest, NextResponse } from 'next/server';

const R = process.env.REPORTING_SERVICE_URL;

/**
 * Proxy for the sales reports. The reporting service resolves the tenant from
 * the verified JWT, so the browser never gets to choose it.
 */
export async function GET(req: NextRequest, { params: pendingParams }: { params: Promise<{ key: string }> }) {
  const params = await pendingParams;
  if (!R) {
    return NextResponse.json(
      {
        error: 'SERVICE_UNAVAILABLE',
        message: 'Reporting service is not configured. Sales reports are not available.',
      },
      { status: 503 }
    );
  }

  const qs = req.nextUrl.searchParams.toString();
  try {
    const res = await fetch(`${R}/api/v1/reports/sales/${params.key}${qs ? `?${qs}` : ''}`, {
      headers: {
        'x-tenant-id': req.headers.get('x-tenant-id') ?? 'default',
        authorization: req.headers.get('authorization') ?? '',
      },
      cache: 'no-store',
    });
    const body = await res.json();
    return NextResponse.json(body, { status: res.status });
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
