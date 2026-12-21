import { NextRequest, NextResponse } from 'next/server';

// The development API client uses same-origin /api. Production uses /bff/cadence.
const base = (process.env.CADENCE_SERVICE_URL || 'http://localhost:3018').replace(/\/api\/v1\/?$/, '');
type Context = { params: Promise<{ path?: string[] }> };
async function proxy(req: NextRequest, { params }: Context) {
  const path = (await params).path?.join('/') || '';
  const auth = req.headers.get('authorization');
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!/^(templates|enroll|[a-z0-9]+\/disposition)?$/.test(path)) return new NextResponse(null, { status: 404 });
  const response = await fetch(base + '/api/v1/rep-steps' + (path ? '/' + path : '') + req.nextUrl.search, {
    method: req.method, headers: { authorization: auth, 'Content-Type': 'application/json' },
    body: req.method === 'POST' ? await req.text() : undefined, cache: 'no-store',
  });
  return NextResponse.json(await response.json(), { status: response.status });
}
export { proxy as GET, proxy as POST };
