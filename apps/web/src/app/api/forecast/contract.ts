import { NextResponse } from 'next/server';
import { z } from 'zod';
import { serviceApiBase } from '@/lib/server/service-url';

export const period = z.string().trim().refine(value => {
  if (/^\d{4}(-Q[1-4]|-(0[1-9]|1[0-2]))?$/.test(value)) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});

export const amount = z.union([z.number(), z.string().trim().regex(/^\d+(\.\d+)?$/)])
  .transform(value => Number(value)).pipe(z.number().finite().nonnegative().lt(1e16));

export const savedForecast = z.object({
  id: z.string().trim().min(1),
  ownerId: z.string().trim().min(1),
  tenantId: z.string().trim().min(1),
  period,
  commitAmount: amount,
  bestCaseAmount: amount,
  pipelineAmount: amount,
  commentary: z.string().nullish(),
  submittedAt: z.string().datetime({ offset: true }),
}).transform(row => ({
  id: row.id, weekOf: row.period, commit: row.commitAmount, bestCase: row.bestCaseAmount,
  pipeline: row.pipelineAmount, notes: row.commentary ?? null, submittedAt: row.submittedAt,
  userId: row.ownerId, tenantId: row.tenantId,
}));

export function forecastHeaders(req: Request) {
  const authorization = req.headers.get('authorization');
  if (!authorization || !/^Bearer \S+$/i.test(authorization)) return null;
  const tenantId = req.headers.get('x-tenant-id');
  return { Authorization: authorization, ...(tenantId ? { 'x-tenant-id': tenantId } : {}) };
}

export function planningUrl() {
  return serviceApiBase(process.env.PLANNING_SERVICE_URL, 'http://localhost:3020') + '/forecasts';
}

export function failure(status: number, message: string) {
  const error = status === 401 ? 'Sign in to access forecasts.' :
    status === 403 ? 'You do not have permission for this forecast action.' : message;
  return NextResponse.json({ error }, { status: status >= 400 && status <= 599 ? status : 502 });
}
