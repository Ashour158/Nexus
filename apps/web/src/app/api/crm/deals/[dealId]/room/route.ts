import { NextRequest, NextResponse } from 'next/server';

/**
 * BFF for the deal room (mutual action plan) of one deal.
 *
 * The panel that consumes this (components/crm/DealRoomPanel.tsx) shipped
 * calling /api/crm/deals/:id/room and /room/items, but only the stakeholders
 * proxy existed — so the mutual action plan 404'd in the browser while the
 * crm-service endpoints behind it were live. These handlers are the missing
 * hop, and they mirror the stakeholders proxy exactly (same env var, same
 * header forwarding, same status passthrough) so the two surfaces fail the
 * same way.
 */
const CRM_SERVICE = process.env.CRM_SERVICE_URL || 'http://localhost:3001';

function forwardHeaders(req: NextRequest): HeadersInit {
  return {
    'x-tenant-id': req.headers.get('x-tenant-id') || 'default',
    authorization: req.headers.get('authorization') ?? '',
  };
}

export async function GET(req: NextRequest, { params: pendingParams }: { params: Promise<{ dealId: string }> }) {
  const params = await pendingParams;
  const res = await fetch(`${CRM_SERVICE}/api/v1/deals/${params.dealId}/room`, {
    headers: forwardHeaders(req),
    cache: 'no-store',
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}

export async function PATCH(req: NextRequest, { params: pendingParams }: { params: Promise<{ dealId: string }> }) {
  const params = await pendingParams;
  const body = await req.json();
  const res = await fetch(`${CRM_SERVICE}/api/v1/deals/${params.dealId}/room`, {
    method: 'PATCH',
    headers: { ...forwardHeaders(req), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}
