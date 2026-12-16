import { NextRequest, NextResponse } from 'next/server';

const FINANCE_URL = `${process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002'}/api/v1`;

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, context: RouteContext) {
  const auth = req.headers.get('authorization');
  if (!auth) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  const { id } = await context.params;
  try {
    const res = await fetch(`${FINANCE_URL}/tax-rates/legal-entities/${encodeURIComponent(id)}`, {
      headers: { Authorization: auth },
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({ success: false, error: 'Invalid upstream response' }));
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Finance service unreachable' },
      { status: 502 }
    );
  }
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  const auth = req.headers.get('authorization');
  if (!auth) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  const { id } = await context.params;
  const body = await req.json().catch(() => ({}));
  try {
    const res = await fetch(`${FINANCE_URL}/tax-rates/legal-entities/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: auth },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({ success: false, error: 'Invalid upstream response' }));
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Finance service unreachable' },
      { status: 502 }
    );
  }
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  const auth = req.headers.get('authorization');
  if (!auth) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  const { id } = await context.params;
  try {
    const res = await fetch(`${FINANCE_URL}/tax-rates/legal-entities/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Authorization: auth },
    });
    const data = await res.json().catch(() => ({ success: false, error: 'Invalid upstream response' }));
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Finance service unreachable' },
      { status: 502 }
    );
  }
}
