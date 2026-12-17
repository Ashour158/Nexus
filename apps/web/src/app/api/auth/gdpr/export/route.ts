import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

export async function POST(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  if (!authorization) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const base = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://auth-service:3000');
  const response = await fetch(base + '/gdpr/export', {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', authorization },
    body: await req.text(),
  });
  return NextResponse.json(await response.json(), { status: response.status, headers: { 'Cache-Control': 'private, no-store' } });
}
