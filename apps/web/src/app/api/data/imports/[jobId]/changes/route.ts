import { NextRequest, NextResponse } from 'next/server';
import { serviceApiBase } from '@/lib/server/service-url';

const base = serviceApiBase(process.env.DATA_SERVICE_URL, 'http://localhost:3015');

async function changes(req: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await params;
  if (!/^c[a-z0-9]+$/.test(jobId)) return NextResponse.json({ success: false }, { status: 400 });
  const result = await fetch(base + '/import/jobs/' + jobId + '/changes', {
    method: req.method, cache: 'no-store', redirect: 'error',
    headers: { 'x-tenant-id': req.headers.get('x-tenant-id') ?? '', authorization: req.headers.get('authorization') ?? '',
      'content-type': 'application/json' },
    ...(req.method === 'POST' && { body: JSON.stringify(await req.json()) }),
  });
  return NextResponse.json(await result.json(), { status: result.status });
}
export { changes as GET, changes as POST };
