import { NextResponse } from 'next/server';
import { quoteUrl } from '@/lib/portal-quote';

type Context = { params: Promise<{ token: string }> };

export async function POST(req: Request, { params }: Context) {
  if (!req.headers.get('content-type')?.startsWith('application/json')) {
    return NextResponse.json({ success: false }, { status: 415 });
  }
  const body = await req.json().catch(() => null);
  if (!['accept', 'reject'].includes(body?.action) || !Number.isInteger(body.version) || body.version < 1) {
    return NextResponse.json({ success: false }, { status: 400 });
  }
  const res = await fetch(quoteUrl((await params).token) + '/' + body.action, {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: body.version }),
  }).catch(() => null);
  const payload = await res?.json().catch(() => null);
  if (!res?.ok || payload?.success !== true) {
    return NextResponse.json({ success: false }, { status: res?.status === 404 || res?.status === 409 ? res.status : 502 });
  }
  const confirmed = payload.data?.statusFlipped === true;
  return NextResponse.json({ confirmed }, { status: confirmed ? 200 : 202 });
}

export async function GET(_req: Request, { params }: Context) {
  const res = await fetch(quoteUrl((await params).token) + '/download', { cache: 'no-store' }).catch(() => null);
  if (!res?.ok || !res.headers.get('content-type')?.startsWith('application/pdf')) {
    return new Response('This PDF is unavailable. Return to the quote and try again.', { status: res?.status === 404 ? 404 : 502 });
  }
  return new Response(res.body, { headers: {
    'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="quote.pdf"', 'Cache-Control': 'private, no-store',
  } });
}
