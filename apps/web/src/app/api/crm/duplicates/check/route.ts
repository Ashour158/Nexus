import { NextRequest, NextResponse } from 'next/server';

const CRM_SERVICE = process.env.CRM_SERVICE_URL || 'http://localhost:3001';

/**
 * Create-time duplicate check. Forwards to the single gated endpoint,
 * POST /api/v1/duplicates/check, which requires the module's READ permission and
 * bounds the matches to records the caller may read. There is no second,
 * ungated path: the GET form of this route is gone.
 */
export async function POST(req: NextRequest) {
  const tenantId = req.headers.get('x-tenant-id') || 'default';
  const body = await req.text();
  const res = await fetch(`${CRM_SERVICE}/api/v1/duplicates/check`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': tenantId,
      authorization: req.headers.get('authorization') ?? '',
    },
    body,
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}
