import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { serviceApiBase } from '@/lib/server/service-url';
import { failure, forecastHeaders } from '../contract';
import { readForecastQuery } from '../read';

const deals = z.object({
  success: z.literal(true),
  data: z.object({
    data: z.array(z.object({
      id: z.string().min(1), tenantId: z.string().min(1), ownerId: z.string().min(1),
      status: z.literal('OPEN'),
    }).passthrough()),
    page: z.number().int(),
    hasNextPage: z.boolean(),
  }),
});

export async function GET(req: NextRequest) {
  const headers = forecastHeaders(req);
  if (!headers) return failure(401, '');
  const query = readForecastQuery(req.nextUrl.searchParams);
  if (!query.success) return failure(400, 'Invalid forecast period, owner or page.');
  const { period, page, limit, ownerId } = query.data;
  try {
    // The CRM register enforces tenant, record sharing, ownership and field visibility.
    const params = new URLSearchParams({
      status: 'OPEN', forecastPeriod: period, page: String(page), limit: String(limit),
      sortBy: 'expectedCloseDate', sortDir: 'asc',
    });
    if (ownerId) params.set('ownerId', ownerId);
    const base = serviceApiBase(process.env.CRM_SERVICE_URL, 'http://localhost:3001');
    const response = await fetch(`${base}/deals?${params}`, {
      headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return failure(response.status, 'Could not load forecast deals.');
    const result = deals.safeParse(await response.json());
    const tenantId = headers['x-tenant-id'];
    if (!result.success || result.data.data.page !== page || result.data.data.data.length > limit ||
      result.data.data.data.some(row => (tenantId && tenantId !== row.tenantId) || (ownerId && ownerId !== row.ownerId))) {
      return failure(502, 'Forecast deals did not match the requested scope.');
    }
    return NextResponse.json(result.data.data.data, { headers: {
      'Cache-Control': 'no-store', 'X-Has-Next-Page': String(result.data.data.hasNextPage),
    } });
  } catch {
    return failure(502, 'Could not load forecast deals.');
  }
}
