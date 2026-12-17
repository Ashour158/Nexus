import { NextRequest, NextResponse } from 'next/server';

export async function POST(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  if (!authorization) return NextResponse.json({ error: 'Sign in to submit' }, { status: 401 });
  const body = await req.json().catch(() => null);
  const { weekOf, notes, commitAmount, bestCaseAmount, pipelineAmount } = body ?? {};
  if (!weekOf || ![commitAmount, bestCaseAmount, pipelineAmount].every(n => Number.isFinite(n) && n >= 0)) {
    return NextResponse.json({ error: 'Supply a period and three nonnegative category totals' }, { status: 400 });
  }

  try {
    const response = await fetch(process.env.PLANNING_SERVICE_URL + '/api/v1/forecasts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', authorization,
        'x-tenant-id': req.headers.get('x-tenant-id') ?? '',
      },
      body: JSON.stringify({
        period: weekOf, commitAmount, bestCaseAmount, pipelineAmount,
        commentary: typeof notes === 'string' ? notes.trim() || undefined : undefined,
      }),
    });
    const result = await response.json();
    if (!response.ok) return NextResponse.json({
      error: typeof result.error === 'string' ? result.error : 'Could not save the forecast',
    }, { status: response.status });
    const row = result.data;
    if (!row?.id || !row.submittedAt) throw new Error('Missing submission receipt');
    return NextResponse.json({
      id: row.id, weekOf: row.period, notes: row.commentary ?? null,
      commit: Number(row.commitAmount), bestCase: Number(row.bestCaseAmount),
      pipeline: Number(row.pipelineAmount), submittedAt: row.submittedAt,
    });
  } catch {
    return NextResponse.json({ error: 'Check your submission history before retrying' }, { status: 502 });
  }
}
