import { NextRequest, NextResponse } from 'next/server';

const CRM_SERVICE = process.env.CRM_SERVICE_URL || 'http://localhost:3001';

function forwardHeaders(req: NextRequest): HeadersInit {
  return {
    'x-tenant-id': req.headers.get('x-tenant-id') || 'default',
    authorization: req.headers.get('authorization') ?? '',
  };
}

/** Ticks a mutual action item off (or reopens it) by setting completedAt. */
export async function PATCH(
  req: NextRequest,
  { params: pendingParams }: { params: Promise<{ dealId: string; id: string }> }
) {
  const params = await pendingParams;
  const body = await req.json();
  const res = await fetch(
    `${CRM_SERVICE}/api/v1/deals/${params.dealId}/room/items/${params.id}`,
    {
      method: 'PATCH',
      headers: { ...forwardHeaders(req), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
  );
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}

export async function DELETE(
  req: NextRequest,
  { params: pendingParams }: { params: Promise<{ dealId: string; id: string }> }
) {
  const params = await pendingParams;
  const res = await fetch(
    `${CRM_SERVICE}/api/v1/deals/${params.dealId}/room/items/${params.id}`,
    { method: 'DELETE', headers: forwardHeaders(req) }
  );
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}
