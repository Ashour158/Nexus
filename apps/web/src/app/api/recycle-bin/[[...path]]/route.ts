import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

const crm = serviceApiBase(process.env.CRM_SERVICE_URL, 'http://localhost:3001');

async function forward(req: NextRequest, { params }: { params: Promise<{ path?: string[] }> }) {
  const token = req.headers.get('authorization');
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { path = [] } = await params;
  const valid = req.method === 'GET'
    ? path.length === 0
    : path.length === 3 && ['contacts', 'accounts', 'leads', 'deals'].includes(path[0] ?? '')
      && /^[a-zA-Z0-9_-]+$/.test(path[1] ?? '') && ['restore', 'hold'].includes(path[2] ?? '');
  if (!valid) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const suffix = path.length ? '/' + path.join('/') : '';
  try {
    const res = await fetch(crm + '/recycle-bin' + suffix + req.nextUrl.search, {
      method: req.method, headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: req.method === 'GET' ? undefined : await req.text(),
      cache: 'no-store', redirect: 'error',
    });
    return NextResponse.json(await res.json(), { status: res.status, headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ success: false, error: { message: 'Archive is temporarily unavailable.' } }, { status: 503 });
  }
}

export { forward as GET, forward as POST };
