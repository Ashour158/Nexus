import { serviceApiBase } from '@/lib/server/service-url';
﻿import { NextRequest, NextResponse } from 'next/server';

const AUTH_URL = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://auth-service:3000');

async function proxy(req: NextRequest, { params: pendingParams }: { params: Promise<{ path: string[] }> }, method: string) {
  const params = await pendingParams;
  const auth = req.headers.get('authorization');
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (params.path.some(segment => !/^[a-zA-Z0-9_-]+$/.test(segment))) {
    return NextResponse.json({ error: 'Invalid job path' }, { status: 400 });
  }
  const path = params.path.join('/');
  const body = method === 'GET' ? undefined : await req.text();
  const search = req.nextUrl.searchParams.toString();
  const res = await fetch(`${AUTH_URL}/data-ownership/${path}${method === 'GET' && search ? `?${search}` : ''}`, {
    method, cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Authorization: auth },
    body,
  });
  const data = await res.json().catch(() => ({}));
  return NextResponse.json(data, { status: res.status, headers: { 'Cache-Control': 'private, no-store' } });
}

export const GET = (req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) => proxy(req, ctx, 'GET');
export const POST = (req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) => proxy(req, ctx, 'POST');
