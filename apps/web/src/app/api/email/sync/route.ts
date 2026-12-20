import { NextRequest, NextResponse } from 'next/server';

export async function POST(req: NextRequest) {
  const base = process.env.EMAIL_SYNC_SERVICE_URL || 'http://localhost:3026';
  const user = req.headers.get('x-user-id');
  if (!user) return NextResponse.json({ success: false }, { status: 401 });
  const res = await fetch(base + '/sync/' + encodeURIComponent(user), {
    method: 'POST', headers: { authorization: req.headers.get('authorization') ?? '' },
  });
  return NextResponse.json(await res.json(), { status: res.status });
}
