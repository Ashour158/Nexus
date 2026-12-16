import { NextRequest, NextResponse } from 'next/server';

const CRM_SERVICE = process.env.CRM_SERVICE_URL || 'http://localhost:3001';

export async function POST(req: NextRequest, { params: pendingParams }: { params: Promise<{ leadId: string }> }) {
  const params = await pendingParams;
  const tenantId = req.headers.get('x-tenant-id') || 'default';
  const res = await fetch(`${CRM_SERVICE}/api/v1/lead-scores/${params.leadId}/recalculate`, {
    method: 'POST',
    headers: { 'x-tenant-id': tenantId, authorization: req.headers.get('authorization') ?? '' },
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}
