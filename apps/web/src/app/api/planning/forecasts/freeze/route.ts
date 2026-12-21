import { NextRequest, NextResponse } from 'next/server';
import { forecastHeaders, failure, planningUrl } from '../../../forecast/contract';

export async function POST(req: NextRequest) {
  const headers = forecastHeaders(req);
  if (!headers) return failure(401, '');
  try {
    const { period, exceptions } = await req.json();
    const res = await fetch(planningUrl() + '/freeze', {
      method: 'POST', body: JSON.stringify({ period, exceptions }), headers: { ...headers, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(20000), redirect: 'error', cache: 'no-store',
    });
    return NextResponse.json(await res.json(), { status: res.status });
  } catch {
    return failure(503, 'Unable to verify freeze status. Refresh this period before retrying.');
  }
}
