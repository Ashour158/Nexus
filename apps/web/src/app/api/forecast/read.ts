import { z } from 'zod';
import { period } from './contract';

const currentQuarter = (now: Date) => `${now.getUTCFullYear()}-Q${Math.floor(now.getUTCMonth() / 3) + 1}`;

const query = z.object({
  period: period.refine(value => value.length <= 7),
  ownerId: z.string().trim().min(1).optional(),
  page: z.coerce.number().int().min(1).max(10000),
  limit: z.coerce.number().int().min(1).max(100),
});

export function readForecastQuery(params: URLSearchParams) {
  return query.safeParse({
    period: params.get('period') ?? params.get('periodKey') ?? currentQuarter(new Date()),
    ownerId: params.get('ownerId') ?? undefined,
    page: params.get('page') ?? 1,
    limit: params.get('limit') ?? params.get('pageSize') ?? 100,
  });
}
