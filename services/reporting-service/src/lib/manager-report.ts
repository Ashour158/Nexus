import { z } from 'zod';

const amount = z.number().finite().nullable();
const row = z.object({
  repId: z.string(), repName: z.string(), openPipeline: amount, weighted: amount, finalForecast: amount,
  bestCase: amount, quota: amount, quotaCurrency: z.string().nullable(), actual: amount, attainment: amount,
  reason: z.string().nullable(), excludedFx: z.object({ open: z.number(), won: z.number() }),
});
const summary = z.object({
  period: z.string(), baseCurrency: z.string().nullable(), asOf: z.string().nullable(), readAt: z.string(),
  fxAsOf: z.string().nullable(), frozenAt: z.string().nullable(), crmAvailable: z.boolean(),
  degradedReasons: z.array(z.string()), reps: z.array(row), unassigned: z.array(row),
});

export function managerReport(input: unknown) {
  const { reps, unassigned, ...meta } = summary.parse(input);
  const seen = new Set<string>();
  const forecast = reps.map(rep => {
    if (!rep.repId || seen.has(rep.repId)) throw new Error('Expected one row per owner');
    seen.add(rep.repId);
    return { ...rep, pipeline: rep.openPipeline, rep: rep.repName, commit: rep.finalForecast, best: rep.bestCase };
  });
  const eligible = forecast.filter(rep => rep.attainment != null && rep.quota != null && rep.quota > 0 &&
    rep.quotaCurrency === meta.baseCurrency && rep.actual != null);
  const bands = {
    onTrack: eligible.filter(r => r.attainment! >= 75).length,
    atRisk: eligible.filter(r => r.attainment! >= 25 && r.attainment! < 75).length,
    behind: eligible.filter(r => r.attainment! < 25).length,
  };
  const cents = (amount: number) => Math.round(amount * 100);
  const totalQuota = eligible.reduce((sum, r) => sum + cents(r.quota!), 0);
  const totalActual = eligible.reduce((sum, r) => sum + cents(r.actual!), 0);
  const excludedFx = [...forecast,...unassigned].reduce((sum, rep) => sum + rep.excludedFx.open + rep.excludedFx.won, 0);
  const missingWonFx = forecast.reduce((n,rep) => n + rep.excludedFx.won,0);
  const delayed = !meta.frozenAt && meta.asOf && Date.parse(meta.readAt) - Date.parse(meta.asOf) > 300_000;
  const reason = !meta.crmAvailable ? 'CRM unavailable'
    : !meta.asOf ? 'CRM timestamp unavailable'
    : delayed ? 'CRM snapshot more than five minutes behind planning'
    : !meta.baseCurrency ? 'Base currency unavailable'
    : missingWonFx ? 'Missing won-deal exchange rates'
    : eligible.length !== forecast.length ? 'Some owners have no comparable target'
    : !eligible.length ? 'No eligible owners' : null;
  const attainmentBasis = {
    period:meta.period, asOf:meta.asOf, fxAsOf:meta.fxAsOf, targetReadAt:meta.readAt,
    source:meta.frozenAt ? 'Frozen forecast' : 'CRM and planning',
    excludedFx:missingWonFx, included:eligible.length, total:forecast.length, reason,
    coverage:!eligible.length ? 'unavailable' : reason ? 'partial' : 'complete',
  };
  const pipelineRisk = forecast.flatMap(r => r.pipeline != null && r.pipeline > 0 && r.weighted != null && r.weighted / r.pipeline < 0.25 ?
    [{ rep: r.rep, detail: 'Weighted pipeline is below 25% of open value' }] : []);
  const coaching = eligible.filter(r => r.attainment! < 25).map(r => ({
    rep: r.rep, metric: 'Quota attainment', deviation: r.attainment + '% of target',
  }));
  return {
    ...meta, attainmentBasis, forecast, unassigned, bands, pipelineRisk, coaching, excludedFx,
    population: { owners: seen.size, eligible: eligible.length, excluded: seen.size - eligible.length },
    attainment: totalQuota ? Math.round(totalActual / totalQuota * 10000) / 100 : null,
    source: meta.frozenAt ? 'Frozen forecast' : 'CRM and planning',
    coverage: meta.degradedReasons.length ? 'partial' : 'complete',
  };
}

export async function readManagerReport(tenantId: string, authorization: string, period = new Date().toISOString().slice(0, 7)) {
  const base = (process.env.PLANNING_SERVICE_URL ?? 'http://localhost:3020').replace(/(?:\/api\/v1)?\/?$/, '');
  const result = await fetch(base + '/api/v1/forecast-overrides/team-summary?periodKey=' + encodeURIComponent(period) + '&partial=true', {
    headers: { authorization, 'x-tenant-id': tenantId }, signal: AbortSignal.timeout(18000), redirect: 'error',
  });
  if (!result.ok) throw Object.assign(new Error('Team report unavailable'), { status: result.status });
  const body = await result.json() as { success?: boolean; data?: { period: string } };
  if (!body.success || body.data?.period !== period) throw new Error('Unexpected forecast period');
  return managerReport(body.data);
}
