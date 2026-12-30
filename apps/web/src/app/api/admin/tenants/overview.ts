import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';
import { serviceApiBase } from '@/lib/server/service-url';

const AUTH_URL = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://auth-service:3000');
const headers = { 'Cache-Control': 'private, no-store' };

function failure(status: number) {
  return NextResponse.json({ error: 'Workspace unavailable' }, { status, headers });
}

export async function workspaceOverview(req: NextRequest, requestedId?: string) {
  let admin;
  try {
    admin = await requireAdmin(req);
  } catch (error) {
    return failure((error as { status?: number })?.status === 403 ? 403 : 401);
  }
  if (!admin.tenantId || (requestedId !== undefined && requestedId !== admin.tenantId)) return failure(404);
  try {
    const response = await fetch(AUTH_URL + '/tenants/me', {
      headers: { Authorization: req.headers.get('authorization') ?? '' },
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) return failure([401, 403, 404].includes(response.status) ? response.status : 502);
    const { data } = await response.json();
    if (data?.id !== admin.tenantId || typeof data.name !== 'string') return failure(502);
    const { id, name, slug, isActive, createdAt } = data;
    const kind=data.settings?.workspaceKind;
    const overview = { id, name, slug, isActive, createdAt,
      ...((kind==='company'||kind==='business_line') && {kind}) };
    return NextResponse.json({ data: requestedId === undefined ? [overview] : overview }, { headers });
  } catch {
    return failure(502);
  }
}
