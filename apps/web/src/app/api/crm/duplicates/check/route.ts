import { NextRequest, NextResponse } from 'next/server';

const CRM_SERVICE = process.env.CRM_SERVICE_URL || 'http://localhost:3001';

export async function GET(req: NextRequest) {
  const tenantId = req.headers.get('x-tenant-id') || 'default';
  const { searchParams } = new URL(req.url);
  const qs = searchParams.toString();
  const res = await fetch(`${CRM_SERVICE}/api/v1/duplicates/check?${qs}`, {
    headers: { 'x-tenant-id': tenantId, authorization: req.headers.get('authorization') ?? '' },
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}

export async function POST(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  if (!authorization) return NextResponse.json({success:false},{status:401});
  try {
    const response = await fetch(`${CRM_SERVICE}/api/v1/duplicates/check`, {
      method: 'POST', cache: 'no-store',
      headers: { authorization, 'x-tenant-id': req.headers.get('x-tenant-id') ?? '', 'Content-Type':'application/json' },
      body: await req.text(),
    });
    return NextResponse.json(await response.json(), { status:response.status, headers:{'Cache-Control':'no-store'} });
  } catch {
    return NextResponse.json({success:false},{status:503});
  }
}
