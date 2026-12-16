import { NextRequest, NextResponse } from 'next/server';

const C = process.env.CRM_SERVICE_URL || 'http://localhost:3001';

function fwd(req: NextRequest): HeadersInit {
  return {
    'x-tenant-id': req.headers.get('x-tenant-id') ?? 'default',
    authorization: req.headers.get('authorization') ?? '',
    'Content-Type': 'application/json',
  };
}

/** Soft-delete one (module, field, roleName) grant. crm-service keeps the row and sets deletedAt. */
export async function DELETE(req: NextRequest, { params: pendingParams }: { params: Promise<{ id: string }> }) {
  const params = await pendingParams;
  const res = await fetch(`${C}/api/v1/field-permissions/${params.id}`, {
    method: 'DELETE',
    headers: fwd(req),
  });
  return NextResponse.json(await res.json().catch(() => ({})), { status: res.status });
}
