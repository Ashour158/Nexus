type ObservedDeal = {
  aiScoredAt: Date | null;
  aiWinProbability: number | null;
  aiInsights: unknown;
  actualCloseDate: Date | null;
  createdAt: Date;
  status: string;
};

export const outcomeWindowDays = 45;
const windowMs = outcomeWindowDays * 86_400_000;
const minimumSample = 20;

function blank() {
  return { sample: 0, wins: 0, probabilities: 0, squaredError: 0 };
}

type Totals = ReturnType<typeof blank>;

function summarize(totals: Totals) {
  return {
    sample: totals.sample, wins: totals.wins,
    predicted: totals.probabilities / totals.sample,
    observed: totals.wins / totals.sample,
    brier: totals.squaredError / totals.sample,
  };
}

function drift(previous: Totals, recent: Totals, limited: boolean) {
  const counts = { previousSample: previous.sample, recentSample: recent.sample };
  if (limited) return { ...counts, status: 'limited' as const };
  if ([previous, recent].some(period => period.sample < minimumSample ||
      period.wins === 0 || period.wins === period.sample)) {
    return { ...counts, status: 'insufficient' as const };
  }
  const before = summarize(previous);
  const after = summarize(recent);
  return {
    ...counts, status: 'measured' as const, previous: before, recent: after,
    brierChange: after.brier - before.brier,
    winRateChange: after.observed - before.observed,
    predictionChange: after.predicted - before.predicted,
  };
}

// Never infer a historical score from today's stage or latest edit time.
export function observedDealOutcomes(rows: ObservedDeal[], asOf: Date, limited = false) {
  const split = asOf.getTime() - windowMs;
  const since = split - windowMs;
  const cohorts = new Map<number | null, {
    total: Totals; previous: Totals; recent: Totals;
  }>();
  const excluded = { timing: 0, evidence: 0 };
  for (const row of rows) {
    const close = row.actualCloseDate?.getTime();
    const scored = row.aiScoredAt?.getTime();
    if (close == null || scored == null || !(row.createdAt.getTime() <= scored &&
        scored < close && close >= since && close <= asOf.getTime()) || !['WON', 'LOST'].includes(row.status)) {
      excluded.timing++;
      continue;
    }
    const details = row.aiInsights as Record<string, unknown> | null;
    const p = row.aiWinProbability;
    const version = details?.modelVersion;
    const prior = version === null && details?.lowData === true;
    const trained = typeof version === 'number' && Number.isSafeInteger(version) && version > 0 && details?.lowData === false;
    if ((!prior && !trained) || typeof p !== 'number' || !(p >= 0 && p <= 1) || details?.probability !== p) {
      excluded.evidence++;
      continue;
    }
    const modelVersion = typeof version === 'number' ? version : null;
    const cohort = cohorts.get(modelVersion) ?? { total: blank(), previous: blank(), recent: blank() };
    const won = Number(row.status === 'WON');
    for (const stats of [cohort.total, close < split ? cohort.previous : cohort.recent]) {
      stats.sample++;
      stats.wins += won;
      stats.probabilities += p;
      stats.squaredError += (p - won) ** 2;
    }
    cohorts.set(modelVersion, cohort);
  }
  return {
    asOf: asOf.toISOString(), since: new Date(since).toISOString(), reviewed: rows.length, excluded,
    comparison: { split: new Date(split).toISOString(), days: outcomeWindowDays, minimumSample },
    cohorts: [...cohorts].map(([modelVersion, parts]) => ({
      modelVersion, ...summarize(parts.total),
      // Default estimates are not a trained version. Do not mix them with one.
      drift: modelVersion === null ? null : drift(parts.previous, parts.recent, limited),
    })),
  };
}
