import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { failure, forecastHeaders, period, planningUrl, savedForecast } from '../contract';

const history = z.object({ success: z.literal(true), data: z.array(savedForecast) });

export async function GET(req: NextRequest) {
  const headers = forecastHeaders(req);
  if (!headers) return failure(401, '');
  const query = period.optional().safeParse(req.nextUrl.searchParams.get('period') ?? undefined);
  if (!query.success) return failure(400, 'Choose a valid forecast period.');
  const url = new URL(planningUrl());
  if (query.data) url.searchParams.set('period', query.data);

  try {
    const response = await fetch(url.toString(), {
      headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return failure(response.status, 'Could not load forecast history.');
    const result = history.safeParse(await response.json());
    const tenant = headers['x-tenant-id'];
    if (!result.success || result.data.data.some(row =>
      (tenant && row.tenantId !== tenant) || (query.data && row.weekOf !== query.data)
    )) return failure(502, 'Forecast history was incomplete. Refresh to try again.');
    return NextResponse.json(result.data.data, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return failure(502, 'Could not load forecast history. Refresh to try again.');
  }
}
