import { salesCalendar } from '@nexus/service-utils';
import { z } from 'zod';

const amount = z.number().finite().nullable();
const row = z.object({
  repId: z.string(), repName: z.string(), openPipeline: amount, weighted: amount, finalForecast: amount,
  repCommit: amount.optional(), submitted: z.boolean().optional(), adjustmentDelta: amount.optional(),
  adjustedAt: z.string().nullish(), overrideNote: z.string().nullish(), adjustedBy: z.string().nullish(),
  bestCase: amount, quota: amount, quotaCurrency: z.string().nullable(), actual: amount, attainment: amount,
  reason: z.string().nullable(), excludedFx: z.object({ open: z.number(), won: z.number() }),
});
const summary = z.object({
  period: z.string(), baseCurrency: z.string().nullable(), asOf: z.string().nullable(), readAt: z.string(),
  fxAsOf: z.string().nullable(), frozenAt: z.string().nullable(), crmAvailable: z.boolean(),
  degradedReasons: z.array(z.string()), reps: z.array(row), unassigned: z.array(row),
});

// Compare the period's working dates to the local date of the source cutoff.
export function workingDays(period: string, asOf: string, tenantId = '') {
  const calendar = salesCalendar(tenantId);
  const [year, unit] = period.split('-');
  const month = !unit ? 0 : unit.startsWith('Q') ? (Number(unit.slice(1)) - 1) * 3 : Number(unit) - 1;
  const months = !unit ? 12 : unit.startsWith('Q') ? 3 : 1;
  const start = Date.UTC(Number(year), month, 1);
  const end = Date.UTC(Number(year), month + months, 1);
  const cutoff = calendar.localDate(Date.parse(asOf));
  let elapsed = 0;
  let total = 0;
  for (let date = start; date < end; date += 86_400_000) {
    if (!calendar.works(date)) continue;
    total++;
    if (date <= cutoff) elapsed++;
  }
  return { start: new Date(start).toISOString(), end: new Date(end - 1).toISOString(),
    timeZone: calendar.timeZone, workingDays: calendar.workingDays,
    elapsed, total, expected: total ? Math.round(elapsed / total * 10000) / 100 : 0 };
}

export function managerReport(input: unknown, tenantId = '') {
  const { reps, unassigned, ...meta } = summary.parse(input);
  const pace = workingDays(meta.period, meta.asOf ?? meta.readAt, tenantId);
  const seen = new Set<string>();
  const forecast = reps.map(rep => {
    if (!rep.repId || seen.has(rep.repId)) throw new Error('Expected one row per owner');
    seen.add(rep.repId);
    return { ...rep, pipeline: rep.openPipeline, rep: rep.repName, commit: rep.submitted ? rep.repCommit ?? null : null,
      gap: rep.attainment == null || rep.quota == null || rep.actual == null ? null : Math.max(0, rep.quota - rep.actual),
      adjustment: rep.submitted ? rep.adjustmentDelta ?? null : null, best: rep.bestCase };
  });
  const eligible = forecast.filter(rep => rep.attainment != null && rep.quota != null && rep.quota > 0 &&
    rep.quotaCurrency === meta.baseCurrency && rep.actual != null);
  const warning = pace.expected * 0.75;
  const bands = {
    onTrack: eligible.filter(r => r.attainment! >= pace.expected).length,
    atRisk: eligible.filter(r => r.attainment! >= warning && r.attainment! < pace.expected).length,
    behind: eligible.filter(r => r.attainment! < warning).length,
  };
  const scale = 10 ** (meta.baseCurrency ? new Intl.NumberFormat('en', { style: 'currency', currency: meta.baseCurrency })
    .resolvedOptions().maximumFractionDigits ?? 2 : 2);
  const minorUnits = (amount: number) => Math.round(amount * scale);
  const totalQuota = eligible.reduce((sum, r) => sum + minorUnits(r.quota!), 0);
  const totalActual = eligible.reduce((sum, r) => sum + minorUnits(r.actual!), 0);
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
    [{ repId: r.repId, rep: r.rep, detail: 'Weighted pipeline is below 25% of open value' }] : []);
  const coaching = eligible.filter(r => r.attainment! < pace.expected).map(r => ({
    repId: r.repId, rep: r.rep, metric: 'Quota attainment', deviation: r.attainment + '% achieved against ' + pace.expected + '% expected',
  }));
  return {
    ...meta, pace, attainmentBasis, forecast, unassigned, bands, pipelineRisk, coaching, excludedFx,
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
  return managerReport(body.data, tenantId);
}
