import { NextRequest, NextResponse } from 'next/server';

type Context = { params: Promise<{ action: string }> };

async function proxy(req: NextRequest, ctx: Context) {
  const { action } = await ctx.params;
  const read = req.method === 'GET';
  const path = read ? (['orders', 'invoices', 'tickets'].includes(action) ? action : null)
    : action === 'login' ? 'auth/login' : action === 'accept' ? 'invite/accept' : null;
  if (!path) return new NextResponse(null, { status: 404 });
  const token = req.headers.get('x-customer-session');
  if (read && !token) return new NextResponse(null, { status: 401 });
  const res = await fetch((process.env.PORTAL_SERVICE_URL ?? 'http://portal-service:3022') + '/portal/' + path, {
    method: req.method, headers: { 'Content-Type': 'application/json', ...(read ? { Authorization: 'Bearer ' + token } : {}) },
    body: read ? undefined : await req.text(), cache: 'no-store',
  });
  return NextResponse.json(await res.json(), { status: res.status, headers: { 'Cache-Control': 'private, no-store' } });
}
export { proxy as GET, proxy as POST };
