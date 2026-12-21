import { NextRequest, NextResponse } from 'next/server';

const BASE = process.env.EMAIL_SYNC_SERVICE_URL || 'http://localhost:3026';

export async function GET(req: NextRequest) {
  const userId = req.headers.get('x-user-id');
  if (!userId) return NextResponse.json({ error: 'Missing user' }, { status: 400 });
  const prefix = req.nextUrl.searchParams.get('calendar') === '1' ? '/calendar' : '';
  try {
    const res = await fetch(`${BASE}${prefix}/connection/${encodeURIComponent(userId)}`, {
      headers: { authorization: req.headers.get('authorization') ?? '' },
      signal: AbortSignal.timeout(8000), cache: 'no-store',
    });
    if (!res.ok) {
      return NextResponse.json({ error: 'Mailbox lookup failed' }, { status: res.status });
    }
    const data = await res.json();
    if (typeof data?.connected !== 'boolean') throw new Error('Invalid mailbox status');
    return NextResponse.json(data);
  } catch {
    return NextResponse.json({ error: 'Mailbox lookup unavailable' }, { status: 502 });
  }
}

export async function DELETE(req: NextRequest) {
  const userId = req.headers.get('x-user-id');
  if (!userId) return NextResponse.json({ error: 'Missing user' }, { status: 400 });
  const prefix = req.nextUrl.searchParams.get('calendar') === '1' ? '/calendar' : '';
  const res = await fetch(`${BASE}${prefix}/connection/${encodeURIComponent(userId)}`, { method: 'DELETE', headers: { authorization: req.headers.get('authorization') ?? '' } });
  const data = await res.json().catch(() => ({}));
  return NextResponse.json(data, { status: res.status });
}
