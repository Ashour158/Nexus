import { NextRequest, NextResponse } from 'next/server';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { serviceApiBase } from '@/lib/server/service-url';
import { amount, failure, forecastHeaders, period, planningUrl, savedForecast } from '../contract';

const category = z.enum(['commit', 'best_case', 'pipeline']);
const submission = z.object({
  weekOf: period,
  notes: z.string().trim().max(4000).nullish().transform(value => value || null),
  dealCategories: z.record(z.string().regex(/^[\w-]+$/), category).optional(),
  commitAmount: amount.optional(),
  bestCaseAmount: amount.optional(),
  pipelineAmount: amount.optional(),
});
const confirmation = z.object({ success: z.literal(true), data: savedForecast });
const dealResponse = z.object({
  success: z.literal(true),
  data: z.object({
    id: z.string(), amount, currency: z.string().min(1), tenantId: z.string().min(1),
  }),
});

// Legacy deal-based submissions must include every selected deal. Loading the
// first page of a register can silently exclude selected or inaccessible rows.
async function totalsByDeal(
  categories: Record<string, z.infer<typeof category>>,
  headers: NonNullable<ReturnType<typeof forecastHeaders>>,
) {
  const base = serviceApiBase(process.env.CRM_SERVICE_URL, 'http://localhost:3001');
  const ids = Object.keys(categories);
  let currency: string | undefined;
  let commit = new Decimal(0), bestCase = new Decimal(0), pipeline = new Decimal(0);
  const signal = AbortSignal.timeout(15000);
  for (let start = 0; start < ids.length; start += 5) {
    const batch = await Promise.all(ids.slice(start, start + 5).map(async id => {
      const res = await fetch(base + '/deals/' + encodeURIComponent(id), {
        headers, cache: 'no-store', redirect: 'error', signal,
      });
      if (!res.ok) return failure(res.status, 'Could not load every selected deal. Review the selection.');
      const parsed = dealResponse.safeParse(await res.json());
      if (!parsed.success || parsed.data.data.id !== id ||
          (headers['x-tenant-id'] && parsed.data.data.tenantId !== headers['x-tenant-id'])) {
        return failure(502, 'A selected deal is missing or incomplete.');
      }
      return parsed.data.data;
    }));
    for (const deal of batch) {
      if (deal instanceof NextResponse) return deal;
      currency ??= deal.currency;
      if (currency !== deal.currency) return failure(400, 'Select deals in the same currency.');
      if (categories[deal.id] === 'commit') commit = commit.plus(deal.amount);
      if (categories[deal.id] !== 'pipeline') bestCase = bestCase.plus(deal.amount);
      pipeline = pipeline.plus(deal.amount);
    }
  }
  return { commitAmount: commit.toNumber(), bestCaseAmount: bestCase.toNumber(), pipelineAmount: pipeline.toNumber() };
}

export async function POST(req: NextRequest) {
  const headers = forecastHeaders(req);
  if (!headers) return failure(401, '');
  const parsed = submission.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return failure(400, 'Check the period, forecast amounts and notes.');
  const { weekOf, notes, dealCategories, ...amounts } = parsed.data;
  try {
    const totals = dealCategories && Object.keys(dealCategories).length
      ? await totalsByDeal(dealCategories, headers) : amounts;
    if (totals instanceof NextResponse) return totals;
    const { commitAmount, bestCaseAmount, pipelineAmount } = totals;
    if (commitAmount === undefined || bestCaseAmount === undefined || pipelineAmount === undefined ||
        !amount.safeParse(pipelineAmount).success) {
      return failure(400, 'Provide all three forecast amounts within the supported range.');
    }
    const response = await fetch(planningUrl(), {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ period: weekOf, commitAmount, bestCaseAmount, pipelineAmount, commentary: notes ?? undefined }),
    });
    if (response.status === 409) return failure(409, 'The period is closed or already submitted. Check history before retrying.');
    if (!response.ok) return failure(response.status, 'Forecast submission failed. Check history before retrying.');
    const result = confirmation.safeParse(await response.json());
    if (result.success) {
      const row = result.data.data;
      // Planning persists Decimal(18,2). Accept the rounded cents it confirmed.
      if (row.weekOf === weekOf && (!headers['x-tenant-id'] || headers['x-tenant-id'] === row.tenantId) &&
          new Decimal(commitAmount).toDecimalPlaces(2).equals(row.commit) && new Decimal(bestCaseAmount).toDecimalPlaces(2).equals(row.bestCase) &&
          new Decimal(pipelineAmount).toDecimalPlaces(2).equals(row.pipeline) && row.notes === (notes ?? null)) {
        return NextResponse.json(row);
      }
    }
  } catch {
    // A timed-out POST can still have committed. Never invent a local receipt.
  }
  return failure(502, 'Could not confirm the forecast. Check history before retrying.');
}
