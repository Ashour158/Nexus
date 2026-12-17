import { NextRequest, NextResponse } from 'next/server';

const BASE = process.env.EMAIL_SYNC_SERVICE_URL || 'http://localhost:3026';

export async function GET(req: NextRequest, { params: pendingParams }: { params: Promise<{ id: string }> }) {
  const params = await pendingParams;
  const userId = encodeURIComponent(req.headers.get('x-user-id') ?? '');
  const res = await fetch(`${BASE}/threads/${userId}/${encodeURIComponent(params.id)}`, { headers: { authorization: req.headers.get("authorization") ?? "" }, cache: "no-store" });
  const data = await res.json().catch(() => []);
  return NextResponse.json(data, { status: res.status });
}
