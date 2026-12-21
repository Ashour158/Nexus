import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { serviceApiBase } from '@/lib/server/service-url';
import { amount, failure, forecastHeaders } from '../contract';
import { readForecastQuery } from '../read';

const team = z.object({
  success: z.literal(true),
  data: z.object({ reps: z.array(z.object({
    repId: z.string().min(1),
    repName: z.string(),
    quota: amount.nullable(),
    repCommit: amount.nullable(),
    bestCase: amount.nullable(),
    pipeline: amount.nullable(),
    submitted: z.boolean(),
    submittedAt: z.string().datetime({ offset: true }).nullable(),
  })) }),
});

export async function GET(req: NextRequest) {
  const headers = forecastHeaders(req);
  if (!headers) return failure(401, '');
  const query = readForecastQuery(req.nextUrl.searchParams);
  if (!query.success) return failure(400, 'Invalid forecast period, owner or page.');
  const { period, ownerId, page, limit } = query.data;
  try {
    const base = serviceApiBase(process.env.PLANNING_SERVICE_URL, 'http://localhost:3020');
    const response = await fetch(`${base}/forecast-overrides/team-summary?periodKey=${period}`, {
      headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return failure(response.status, 'Could not load the team forecast.');
    const result = team.safeParse(await response.json());
    if (!result.success) return failure(502, 'The team forecast was incomplete.');
    const visible = result.data.data.reps.filter(rep => !ownerId || rep.repId === ownerId);
    const rows = visible.slice((page - 1) * limit, page * limit).map(rep => ({
      userId: rep.repId, name: rep.repName, quota: rep.quota,
      commit: rep.repCommit, bestCase: rep.bestCase, pipeline: rep.pipeline,
      submitted: rep.submitted, submittedAt: rep.submittedAt,
    }));
    return NextResponse.json(rows, { headers: {
      'Cache-Control': 'no-store', 'X-Has-Next-Page': String(page * limit < visible.length),
    } });
  } catch {
    return failure(502, 'Could not load the team forecast.');
  }
}
