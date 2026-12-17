import { NextRequest, NextResponse } from 'next/server';

const NOTIFICATION_SERVICE_URL =
  process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:3003';

async function proxy(
  req: NextRequest,
  ctx: { params: Promise<{ path?: string[] }> }
): Promise<NextResponse> {
  const auth = req.headers.get('authorization');
  if (!auth) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  const { path = [] } = await ctx.params;
  const suffix = path.length > 0 ? `/${path.join('/')}` : '';
  const target = `${NOTIFICATION_SERVICE_URL}/api/v1/notifications/reminders${suffix}`;

  const init: RequestInit = {
    method: req.method,
    headers: {
      authorization: auth,
      'x-tenant-id': req.headers.get('x-tenant-id') ?? 'default',
      ...(req.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
    },
    cache: 'no-store',
  };

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const body = await req.text();
    if (body) init.body = body;
  }

  const res = await fetch(target, init);
  const data = await res.json().catch(() => ({}));
  return NextResponse.json(data, { status: res.status });
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }) {
  return proxy(req, ctx);
}
export async function PUT(req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }) {
  return proxy(req, ctx);
}
export async function POST(req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }) {
  return proxy(req, ctx);
}
