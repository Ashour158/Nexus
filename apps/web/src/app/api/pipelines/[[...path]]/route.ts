import { NextRequest, NextResponse } from 'next/server';

const CRM_URL = process.env.CRM_SERVICE_URL
  ? `${process.env.CRM_SERVICE_URL}/api/v1`
  : process.env.NEXT_PUBLIC_CRM_URL ?? 'http://localhost:3001/api/v1';

async function proxy(
  req: NextRequest,
  { params: pendingParams }: { params: Promise<{ path?: string[] }> },
  method: string
) {
  const params = await pendingParams;
  const auth = req.headers.get('authorization');
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const path = params.path?.join('/') ?? '';
  const body = method !== 'GET' ? await req.text() : undefined;
  const search = req.nextUrl.searchParams.toString();

  const res = await fetch(
    `${CRM_URL}/pipelines${path ? `/${path}` : ''}${method === 'GET' && search ? `?${search}` : ''}`,
    {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: auth,
        'x-tenant-id': req.headers.get('x-tenant-id') ?? 'default',
      },
      body,
    }
  );
  const data = await res.json().catch(() => ({}));
  return NextResponse.json(data, { status: res.status });
}

export const GET = (req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }) =>
  proxy(req, ctx, 'GET');
export const POST = (req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }) =>
  proxy(req, ctx, 'POST');
export const PATCH = (req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }) =>
  proxy(req, ctx, 'PATCH');
export const DELETE = (req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }) =>
  proxy(req, ctx, 'DELETE');
